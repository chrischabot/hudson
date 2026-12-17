import { characterEnd } from "@hudson/shared/output";

const CODEMODE_WORKER_DEFAULT_MEMORY_LIMIT = 64 * 1024 * 1024;
const CODEMODE_WORKER_DEFAULT_INTERRUPT_STEPS = 200_000;
const CODEMODE_HARD_MAX_OUTPUT_CHARS = 16_777_216;

interface CodeModeToolBinding {
	readonly name: string;
	readonly alias: string;
}

type CodeModeHostPacket =
	| {
			readonly kind: "run";
			readonly runId: string;
			readonly code: string;
			readonly seed: number;
			readonly nowMs: number;
			readonly allowedTools: readonly CodeModeToolBinding[];
			readonly maxOutputChars: number;
			readonly maxOutputItems: number;
			readonly maxInterruptSteps: number;
			readonly interruptBuffer: SharedArrayBuffer;
	  }
	| {
			readonly kind: "tool_reply";
			readonly runId: string;
			readonly callId: string;
			readonly ok: true;
			readonly resultJson?: string;
	  }
	| {
			readonly kind: "tool_reply";
			readonly runId: string;
			readonly callId: string;
			readonly ok: false;
			readonly error: string;
			readonly errorCode?: string;
	  }
	| {
			readonly kind: "stop";
			readonly runId: string;
	  };

type CodeModeWorkerFailureCode =
	| "syntax_error"
	| "runtime_error"
	| "timeout"
	| "interrupted"
	| "output_overflow";

type CodeModeWorkerPacket =
	| {
			readonly kind: "tool_call";
			readonly runId: string;
			readonly callId: string;
			readonly toolName: string;
			readonly args: Record<string, unknown>;
			readonly wait: boolean;
	  }
	| {
			readonly kind: "completed";
			readonly runId: string;
			readonly output: string;
			readonly fullOutput?: string;
			readonly returnValue?: unknown;
			readonly truncated: boolean;
	  }
	| {
			readonly kind: "failed";
			readonly runId: string;
			readonly code: CodeModeWorkerFailureCode;
			readonly message: string;
			readonly output: string;
			readonly truncated: boolean;
	  }
	| {
			readonly kind: "settled";
			readonly runId: string;
	  };

interface QuickJsValueHandle {
	readonly isUndefined: boolean;
	readonly isNull: boolean;
	readonly isBool: boolean;
	readonly isNumber: boolean;
	readonly isString: boolean;
	readonly isError: boolean;
	readonly isPromise: boolean;
	readonly promiseState: number;
	toBoolean(): boolean;
	toNumber(): number;
	toString(): string;
	getProp(name: string): QuickJsValueHandle;
	setProp(name: string, value: QuickJsValueHandle): void;
	dispose(): void;
}

interface QuickJsDeferred {
	readonly handle: QuickJsValueHandle;
	resolve(value: QuickJsValueHandle): void;
	reject(value: QuickJsValueHandle): void;
}

interface QuickJsVm {
	readonly global: QuickJsValueHandle;
	readonly undefined: QuickJsValueHandle;
	evalCode(code: string, filename?: string, flags?: number): QuickJsValueHandle;
	executePendingJobs(): number;
	newString(str: string): QuickJsValueHandle;
	newError(messageOrError: string | Error): QuickJsValueHandle;
	newFunction(
		name: string,
		fn: (this: QuickJsValueHandle, ...args: QuickJsValueHandle[]) => QuickJsValueHandle,
	): QuickJsValueHandle;
	newPromise(): QuickJsDeferred;
	resolvePromise(
		promiseHandle: QuickJsValueHandle,
	): Promise<{ readonly value: QuickJsValueHandle } | { readonly error: QuickJsValueHandle }>;
	setProp(obj: QuickJsValueHandle, key: string, value: QuickJsValueHandle): void;
	dump(handle: QuickJsValueHandle): unknown;
	dispose(): void;
}

interface QuickJsModuleApi {
	readonly MAX_STACK_SIZE: number;
	readonly QuickJS: {
		create(options: {
			readonly wasm: WebAssembly.Module;
			readonly memoryLimit?: number;
			readonly maxStackSize?: number;
			readonly interruptHandler?: () => boolean;
		}): Promise<QuickJsVm>;
	};
}

interface LoadedQuickJsRuntime {
	readonly api: QuickJsModuleApi;
	readonly wasmModule: WebAssembly.Module;
}

interface WorkerGlobalScopeLike {
	postMessage(message: CodeModeWorkerPacket): void;
	addEventListener(type: "message", listener: (event: { readonly data: unknown }) => void): void;
}

interface PendingToolPromise {
	readonly deferred: QuickJsDeferred;
}

interface ActiveRunControl {
	readonly runId: string;
	readonly handleReply: (
		packet: Extract<CodeModeHostPacket, { readonly kind: "tool_reply" }>,
	) => void;
	readonly stop: () => void;
}

let cachedRuntime: LoadedQuickJsRuntime | undefined;
let runtimePromise: Promise<LoadedQuickJsRuntime> | undefined;

async function loadQuickJsRuntime(): Promise<LoadedQuickJsRuntime> {
	if (cachedRuntime !== undefined) {
		return cachedRuntime;
	}
	if (runtimePromise === undefined) {
		// invariant(W1/S4): dynamically import quickjs-wasi and compile quickjs.wasm only inside the worker on first run
		runtimePromise = (async () => {
			const api: QuickJsModuleApi = await import("quickjs-wasi");
			const { default: wasmUrl } = await import("quickjs-wasi/quickjs.wasm", {
				with: { type: "file" },
			});
			const wasmBytes = new Uint8Array(await Bun.file(wasmUrl).arrayBuffer());
			const wasmModule = await WebAssembly.compile(wasmBytes);
			cachedRuntime = { api, wasmModule };
			return cachedRuntime;
		})().catch((cause) => {
			runtimePromise = undefined;
			throw cause;
		});
	}
	return runtimePromise;
}

function sanitizeCloneable(value: unknown, depth = 0): unknown {
	if (
		value === undefined ||
		value === null ||
		typeof value === "boolean" ||
		typeof value === "number" ||
		typeof value === "string"
	) {
		return value;
	}
	if (typeof value === "bigint") {
		return value.toString();
	}
	if (typeof value === "function" || typeof value === "symbol") {
		return undefined;
	}
	if (depth >= 32) {
		return undefined;
	}
	if (Array.isArray(value)) {
		return value.map((item) => sanitizeCloneable(item, depth + 1));
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (value instanceof Error) {
		return { name: value.name, message: value.message };
	}
	if (typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
			const clean = sanitizeCloneable(entry, depth + 1);
			if (clean !== undefined) {
				out[key] = clean;
			}
		}
		return out;
	}
	return undefined;
}

function buildGuestPrelude(
	seed: number,
	nowMs: number,
	allowedTools: readonly CodeModeToolBinding[],
): string {
	return [
		"(function() {",
		`  let __prngState = (${seed >>> 0}) >>> 0;`,
		"  Math.random = function random() {",
		"    __prngState = (__prngState + 0x6d2b79f5) >>> 0;",
		"    let t = Math.imul(__prngState ^ (__prngState >>> 15), 1 | __prngState);",
		"    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;",
		"    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;",
		"  };",
		`  const __fixedNow = ${Math.trunc(nowMs)};`,
		"  const __OrigDate = Date;",
		"  function __HudsonDate(...args) {",
		"    if (!(this instanceof __HudsonDate)) {",
		"      return new __OrigDate(__fixedNow).toString();",
		"    }",
		"    if (args.length === 0) return new __OrigDate(__fixedNow);",
		"    return new __OrigDate(...args);",
		"  }",
		"  __HudsonDate.prototype = __OrigDate.prototype;",
		"  __HudsonDate.now = () => __fixedNow;",
		"  __HudsonDate.parse = __OrigDate.parse.bind(__OrigDate);",
		"  __HudsonDate.UTC = __OrigDate.UTC.bind(__OrigDate);",
		"  globalThis.Date = __HudsonDate;",
		"  function __formatArg(value) {",
		'    if (typeof value === "string") return value;',
		'    if (value === undefined) return "undefined";',
		'    if (value === null) return "null";',
		'    if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);',
		'    if (value instanceof Error) return value.stack || value.name + ": " + value.message;',
		"    try { return JSON.stringify(value); } catch { return String(value); }",
		"  }",
		"  function __emitArgs(args) {",
		'    const line = args.map(__formatArg).join(" ");',
		"    __hudson_emit__(line);",
		"  }",
		"  globalThis.console = Object.freeze({",
		"    log: (...args) => __emitArgs(args),",
		"    info: (...args) => __emitArgs(args),",
		"    warn: (...args) => __emitArgs(args),",
		"    error: (...args) => __emitArgs(args),",
		"  });",
		"  globalThis.print = (...args) => __emitArgs(args);",
		"  globalThis.text = (value) => __emitArgs([value]);",
		"  globalThis.isHeld = function isHeld(value) {",
		'    return Boolean(value && typeof value === "object" && value.held === true && typeof value.confirmation === "string");',
		"  };",
		"  const __EXIT_TAG = Symbol.for('hudson.codemode.exit');",
		"  globalThis.exit = function exit(value) {",
		"    throw { [__EXIT_TAG]: true, value };",
		"  };",
		"  globalThis.__hudson_run__ = async function __hudson_run__(fn) {",
		"    try {",
		"      return await fn();",
		"    } catch (err) {",
		"      if (err && typeof err === 'object' && err[__EXIT_TAG] === true) {",
		"        return err.value;",
		"      }",
		"      throw err;",
		"    }",
		"  };",
		"  const __kv = new Map();",
		"  let __kvChars = 0;",
		"  const __KV_MAX_VALUE = 262144;",
		"  const __KV_MAX_TOTAL = 1048576;",
		"  globalThis.store = function store(key, value) {",
		'    if (typeof key !== "string" || key.length === 0) throw new TypeError("store key must be a non-empty string.");',
		"    const serialized = JSON.stringify(value === undefined ? null : value);",
		'    if (serialized.length > __KV_MAX_VALUE) throw new RangeError("store value exceeds 256 Ki chars.");',
		"    const prev = __kv.get(key);",
		"    const nextTotal = __kvChars - (prev ? prev.length : 0) + serialized.length;",
		'    if (nextTotal > __KV_MAX_TOTAL) throw new RangeError("store total exceeds 1 Mi chars.");',
		"    __kv.set(key, serialized);",
		"    __kvChars = nextTotal;",
		"  };",
		"  globalThis.load = function load(key) {",
		'    if (typeof key !== "string" || key.length === 0) throw new TypeError("load key must be a non-empty string.");',
		"    const serialized = __kv.get(key);",
		"    return serialized === undefined ? undefined : JSON.parse(serialized);",
		"  };",
		`  const __allowedBindings = ${JSON.stringify(allowedTools)};`,
		"  const __allowedNameSet = new Set(__allowedBindings.map((b) => b.name));",
		"  const __aliasToName = new Map();",
		"  for (const b of __allowedBindings) {",
		"    __aliasToName.set(b.name, b.name);",
		"    if (b.alias && !__aliasToName.has(b.alias)) __aliasToName.set(b.alias, b.name);",
		"  }",
		"  globalThis.ALL_TOOLS = Object.freeze(__allowedBindings.map((b) => b.name));",
		"  globalThis.tool = function tool(name, args, options) {",
		'    if (typeof name !== "string" || name.length === 0) {',
		'      return Promise.reject(new TypeError("Tool name must be a non-empty string."));',
		"    }",
		"    const resolvedName = __aliasToName.get(name) ?? name;",
		"    if (!__allowedNameSet.has(resolvedName)) {",
		'      return Promise.reject(new Error("Tool " + JSON.stringify(name) + " is not allowed in this run."));',
		"    }",
		'    if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {',
		'      return Promise.reject(new TypeError("Tool arguments must be a plain object."));',
		"    }",
		'    const wait = options && typeof options === "object" && options.wait === false ? false : true;',
		"    let serialized;",
		"    try {",
		"      serialized = JSON.stringify(args === undefined || args === null ? {} : args);",
		"    } catch {",
		'      return Promise.reject(new TypeError("Tool arguments must be JSON-serializable."));',
		"    }",
		"    return __hudson_invoke__(resolvedName, serialized, wait).then((raw) => {",
		'      if (raw === undefined || raw === "") return undefined;',
		"      return JSON.parse(raw);",
		"    });",
		"  };",
		"  const __toolsTarget = Object.create(null);",
		"  for (const b of __allowedBindings) {",
		"    const fn = (args, options) => globalThis.tool(b.name, args, options);",
		"    __toolsTarget[b.name] = fn;",
		"    if (b.alias && b.alias !== b.name && !(b.alias in __toolsTarget)) {",
		"      __toolsTarget[b.alias] = fn;",
		"    }",
		"  }",
		"  globalThis.tools = new Proxy(__toolsTarget, {",
		"    get(target, prop) {",
		'      if (typeof prop !== "string") return undefined;',
		"      if (prop in target) return target[prop];",
		"      return (args, options) => globalThis.tool(prop, args, options);",
		"    },",
		"  });",
		"})();",
	].join("\n");
}

function extractErrorDetails(
	vm: QuickJsVm,
	handle: QuickJsValueHandle,
): {
	readonly name: string;
	readonly message: string;
} {
	if (handle.isError) {
		const nameHandle = handle.getProp("name");
		const messageHandle = handle.getProp("message");
		try {
			const name = nameHandle.isUndefined ? "Error" : nameHandle.toString();
			const message = messageHandle.isUndefined ? handle.toString() : messageHandle.toString();
			return { name, message };
		} finally {
			nameHandle.dispose();
			messageHandle.dispose();
		}
	}
	if (handle.isString) {
		return { name: "Error", message: handle.toString() };
	}
	const dumped = vm.dump(handle);
	if (dumped instanceof Error) {
		return { name: dumped.name, message: dumped.message };
	}
	return { name: "Error", message: String(dumped) };
}

function classifyFailure(
	interruptReason: "timeout" | "interrupted" | undefined,
	outputOverflow: boolean,
	errorName: string,
	errorMessage: string,
): CodeModeWorkerFailureCode {
	if (outputOverflow) return "output_overflow";
	if (interruptReason !== undefined) return interruptReason;
	if (errorName === "SyntaxError") return "syntax_error";
	if (errorName === "InternalError" && errorMessage.toLowerCase().includes("interrupted")) {
		return "interrupted";
	}
	return "runtime_error";
}

function executeInWorker(
	scope: WorkerGlobalScopeLike,
	packet: Extract<CodeModeHostPacket, { readonly kind: "run" }>,
	onDone: () => void,
): ActiveRunControl {
	const { runId } = packet;
	const interruptView = new Int32Array(packet.interruptBuffer);
	const pendingCalls = new Map<string, PendingToolPromise>();

	let active = true;
	let vm: QuickJsVm | undefined;
	let nextCallSeq = 0;
	let interruptReason: "timeout" | "interrupted" | undefined;
	let outputOverflow = false;
	let truncated = false;
	let outputChars = 0;
	let totalEmittedChars = 0;
	const chunks: string[] = [];
	const lines: string[] = [];
	const outputItems: string[] = [];

	let resolveStop: (() => void) | undefined;
	const stopPromise = new Promise<"stopped">((resolve) => {
		resolveStop = () => resolve("stopped");
	});

	const formatOutput = (): string => outputItems.join("\n");

	const handleReply = (
		reply: Extract<CodeModeHostPacket, { readonly kind: "tool_reply" }>,
	): void => {
		if (!active || vm === undefined) return;
		const pending = pendingCalls.get(reply.callId);
		if (!pending) return;
		pendingCalls.delete(reply.callId);

		if (reply.ok) {
			const valHandle =
				reply.resultJson === undefined ? vm.undefined : vm.newString(reply.resultJson);
			try {
				pending.deferred.resolve(valHandle);
			} finally {
				if (reply.resultJson !== undefined) {
					valHandle.dispose();
				}
			}
		} else {
			const errHandle = vm.newError(reply.error);
			try {
				if (reply.errorCode !== undefined) {
					const codeHandle = vm.newString(reply.errorCode);
					try {
						errHandle.setProp("code", codeHandle);
					} finally {
						codeHandle.dispose();
					}
				}
				pending.deferred.reject(errHandle);
			} finally {
				errHandle.dispose();
			}
		}

		try {
			vm.executePendingJobs();
		} catch {
			// invariant(5.2): host-side job exceptions surface via the top-level promise rejection or interrupt handler
		}
	};

	const stop = (): void => {
		if (!active) return;
		active = false;
		const flag = Atomics.load(interruptView, 0);
		if (flag === 2) {
			interruptReason = "timeout";
		} else {
			interruptReason ??= "interrupted";
			Atomics.store(interruptView, 0, 1);
		}
		resolveStop?.();
	};

	void (async () => {
		let steps = 0;
		const maxSteps =
			packet.maxInterruptSteps > 0
				? packet.maxInterruptSteps
				: CODEMODE_WORKER_DEFAULT_INTERRUPT_STEPS;

		try {
			const runtime = await loadQuickJsRuntime();
			if (!active) {
				scope.postMessage({
					kind: "failed",
					runId,
					code: interruptReason ?? "interrupted",
					message:
						interruptReason === "timeout"
							? "Code mode execution timed out."
							: "Code mode execution interrupted.",
					output: formatOutput(),
					truncated,
				});
				return;
			}

			vm = await runtime.api.QuickJS.create({
				wasm: runtime.wasmModule,
				memoryLimit: CODEMODE_WORKER_DEFAULT_MEMORY_LIMIT,
				maxStackSize: runtime.api.MAX_STACK_SIZE,
				interruptHandler: () => {
					const flag = Atomics.load(interruptView, 0);
					if (flag !== 0) {
						interruptReason = flag === 2 ? "timeout" : "interrupted";
						return true;
					}
					if (!active) {
						interruptReason ??= "interrupted";
						return true;
					}
					steps += 1;
					if (steps > maxSteps) {
						interruptReason = "timeout";
						return true;
					}
					return false;
				},
			});

			const currentVm = vm;

			const emitFn = currentVm.newFunction("__hudson_emit__", (...args) => {
				const rawText = args[0] ? args[0].toString() : "";
				totalEmittedChars += rawText.length + (lines.length ? 1 : 0);
				if (totalEmittedChars > CODEMODE_HARD_MAX_OUTPUT_CHARS) {
					outputOverflow = true;
					Atomics.store(interruptView, 0, 1);
					return currentVm.undefined;
				}
				if (lines.length === 1024) {
					chunks.push(lines.join("\n"));
					lines.length = 0;
				}
				lines.push(rawText);
				if (truncated) return currentVm.undefined;
				if (outputItems.length >= packet.maxOutputItems) {
					truncated = true;
					return currentVm.undefined;
				}
				const separatorCost = outputItems.length > 0 ? 1 : 0;
				const remaining = packet.maxOutputChars - outputChars - separatorCost;
				if (remaining <= 0) {
					truncated = true;
					return currentVm.undefined;
				}
				if (rawText.length > remaining) {
					const end = characterEnd(rawText, remaining);
					outputItems.push(rawText.slice(0, end));
					outputChars += separatorCost + end;
					truncated = true;
				} else {
					outputItems.push(rawText);
					outputChars += separatorCost + rawText.length;
				}
				return currentVm.undefined;
			});
			currentVm.setProp(currentVm.global, "__hudson_emit__", emitFn);
			emitFn.dispose();

			const invokeFn = currentVm.newFunction("__hudson_invoke__", (...args) => {
				const toolName = args[0] ? args[0].toString() : "";
				const argsJson = args[1] ? args[1].toString() : "{}";
				const wait = args[2] ? args[2].toBoolean() : true;
				const callId = `c${++nextCallSeq}`;
				const deferred = currentVm.newPromise();
				pendingCalls.set(callId, { deferred });
				let parsedArgs: Record<string, unknown> = {};
				try {
					const parsed = JSON.parse(argsJson) as unknown;
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						parsedArgs = parsed as Record<string, unknown>;
					}
				} catch {
					parsedArgs = {};
				}
				scope.postMessage({
					kind: "tool_call",
					runId,
					callId,
					toolName,
					args: parsedArgs,
					wait,
				});
				return deferred.handle;
			});
			currentVm.setProp(currentVm.global, "__hudson_invoke__", invokeFn);
			invokeFn.dispose();

			const preludeHandle = currentVm.evalCode(
				buildGuestPrelude(packet.seed, packet.nowMs, packet.allowedTools),
				"<hudson-prelude>",
			);
			preludeHandle.dispose();

			const wrappedSource = `__hudson_run__(async function __hudson_script__() {\n${packet.code}\n})`;
			const resultHandle = currentVm.evalCode(wrappedSource, "<codemode>");
			try {
				currentVm.executePendingJobs();
				const settled = await Promise.race([currentVm.resolvePromise(resultHandle), stopPromise]);

				if (settled === "stopped") {
					const code = outputOverflow ? "output_overflow" : (interruptReason ?? "interrupted");
					scope.postMessage({
						kind: "failed",
						runId,
						code,
						message:
							code === "timeout"
								? "Code mode execution timed out."
								: code === "output_overflow"
									? "Code mode output exceeded maximum safe ceiling."
									: "Code mode execution interrupted.",
						output: formatOutput(),
						truncated,
					});
					return;
				}

				if ("error" in settled) {
					const details = extractErrorDetails(currentVm, settled.error);
					settled.error.dispose();
					const code = classifyFailure(
						interruptReason,
						outputOverflow,
						details.name,
						details.message,
					);
					scope.postMessage({
						kind: "failed",
						runId,
						code,
						message: details.message,
						output: formatOutput(),
						truncated,
					});
					return;
				}

				const rawReturn = settled.value.isUndefined
					? undefined
					: sanitizeCloneable(currentVm.dump(settled.value));
				settled.value.dispose();

				if (outputOverflow) {
					scope.postMessage({
						kind: "failed",
						runId,
						code: "output_overflow",
						message: "Code mode output exceeded maximum safe ceiling.",
						output: formatOutput(),
						truncated: true,
					});
					return;
				}

				if (rawReturn !== undefined) {
					let serializedReturn = "";
					try {
						serializedReturn = JSON.stringify(rawReturn) ?? "";
					} catch {
						serializedReturn = String(rawReturn);
					}
					if (serializedReturn.length > packet.maxOutputChars) {
						scope.postMessage({
							kind: "failed",
							runId,
							code: "output_overflow",
							message: `Code mode return value (${serializedReturn.length} chars) exceeds maximum output budget (${packet.maxOutputChars} chars).`,
							output: formatOutput(),
							truncated: true,
						});
						return;
					}
				}

				scope.postMessage({
					kind: "completed",
					runId,
					output: formatOutput(),
					...(truncated ? { fullOutput: [...chunks, lines.join("\n")].join("\n") } : {}),
					...(rawReturn !== undefined ? { returnValue: rawReturn } : {}),
					truncated,
				});
			} finally {
				resultHandle.dispose();
			}
		} catch (cause) {
			const errorName = cause instanceof Error ? cause.name : "Error";
			const errorMessage = cause instanceof Error ? cause.message : String(cause);
			const code = classifyFailure(interruptReason, outputOverflow, errorName, errorMessage);
			scope.postMessage({
				kind: "failed",
				runId,
				code,
				message: errorMessage,
				output: formatOutput(),
				truncated,
			});
		} finally {
			active = false;
			pendingCalls.clear();
			if (vm !== undefined) {
				try {
					vm.dispose();
				} catch {
					// invariant(5.2): always release QuickJS WASM instance even if a guest error left handles behind
				}
				vm = undefined;
			}
			onDone();
			scope.postMessage({ kind: "settled", runId });
		}
	})();

	return { runId, handleReply, stop };
}

function attachWorkerLoop(): void {
	const candidate: Partial<WorkerGlobalScopeLike> = globalThis;
	if (
		typeof candidate.postMessage !== "function" ||
		typeof candidate.addEventListener !== "function"
	) {
		return;
	}
	const scope = candidate as WorkerGlobalScopeLike;
	let current: ActiveRunControl | undefined;

	scope.addEventListener("message", (event) => {
		const data = event.data;
		if (!data || typeof data !== "object") return;
		const packet = data as CodeModeHostPacket;

		if (packet.kind === "run") {
			if (current !== undefined) {
				current.stop();
			}
			const runId = packet.runId;
			current = executeInWorker(scope, packet, () => {
				if (current?.runId === runId) {
					current = undefined;
				}
			});
			return;
		}

		if (current === undefined || current.runId !== packet.runId) {
			return;
		}

		if (packet.kind === "tool_reply") {
			current.handleReply(packet);
			return;
		}

		if (packet.kind === "stop") {
			current.stop();
		}
	});
}

attachWorkerLoop();
