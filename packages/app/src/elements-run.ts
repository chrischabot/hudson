import type { ComposerAttachment, VoiceDictationState } from "@hudson/elements";
import type { PanelRegion } from "@hudson/ui-logic";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	composerUi,
	currentAttachmentUploader,
	currentElementsRoomBridge,
	defaultVoiceState,
	type ElementsEvent,
} from "./elements-state.ts";
import type { HudsonAppController } from "./shell.ts";
import type { DockItem, ThreadViewData } from "./workspace-views.ts";

const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const pendingFiles = new Map<string, File>();
const dictations = new Map<string, { stop: () => void }>();
const dockCleanups = new Map<string, () => void>();
const dockOpenSeq = new Map<string, number>();

const SendMessage = Schema.Struct({ text: Schema.String });
const OpenUrl = Schema.Struct({ url: Schema.String });
const OpenFile = Schema.Struct({ path: Schema.String });
const CopyText = Schema.Struct({ text: Schema.String });

const browserWindow = (): Window | undefined =>
	typeof globalThis.window === "object" ? globalThis.window : undefined;

const patchThread = (
	ctrl: HudsonAppController,
	threadId: string,
	patch: (thread: ThreadViewData) => ThreadViewData,
) =>
	ctrl.updateWorkspace((prev) => {
		const thread = prev.threads[threadId];
		return thread === undefined
			? prev
			: { ...prev, threads: { ...prev.threads, [threadId]: patch(thread) } };
	});

const patchAttachment = (
	ctrl: HudsonAppController,
	threadId: string,
	id: string,
	patch: { readonly [K in keyof ComposerAttachment]?: ComposerAttachment[K] | undefined },
) =>
	patchThread(ctrl, threadId, (thread) => ({
		...thread,
		composerAttachments: thread.composerAttachments.map((att) =>
			att.id === id
				? (Object.fromEntries(
						Object.entries({ ...att, ...patch }).filter(([, value]) => value !== undefined),
					) as unknown as ComposerAttachment)
				: att,
		),
	}));

function uiSpecAction(
	ctrl: HudsonAppController,
	threadId: string,
	action: string,
	params: unknown,
): Effect.Effect<void, unknown> {
	switch (action) {
		case "sendMessage":
			return Effect.gen(function* () {
				const { text } = yield* Schema.decodeUnknownEffect(SendMessage)(params);
				patchThread(ctrl, threadId, (thread) => ({ ...thread, composerDraft: text }));
				yield* ctrl.submitComposer(threadId, "steer");
			});
		case "openUrl":
			return Schema.decodeUnknownEffect(OpenUrl)(params).pipe(
				Effect.flatMap(({ url }) =>
					Effect.sync(() => {
						const protocol = new URL(url).protocol;
						if (protocol === "https:" || protocol === "http:")
							browserWindow()?.open(url, "_blank", "noopener,noreferrer");
					}),
				),
			);
		case "copyText":
			return Schema.decodeUnknownEffect(CopyText)(params).pipe(
				Effect.flatMap(({ text }) =>
					Effect.tryPromise(
						() => browserWindow()?.navigator.clipboard.writeText(text) ?? Promise.resolve(),
					),
				),
			);
		case "openFile":
			return Schema.decodeUnknownEffect(OpenFile)(params).pipe(
				Effect.flatMap(({ path }) =>
					Effect.gen(function* () {
						const bridge = currentElementsRoomBridge();
						let text = "";
						let pdfBase64: string | undefined;
						if (bridge !== undefined) {
							const loaded = yield* Effect.promise(async () => {
								try {
									const res = await bridge.fetchRoom(
										`/room/file?path=${encodeURIComponent(path)}`,
										{ method: "GET" },
									);
									if (!res.ok) return { error: `Could not open ${path} (HTTP ${res.status}).` };
									return (await res.json()) as {
										text?: string;
										base64?: string;
										mime?: string;
										error?: string;
									};
								} catch {
									return { error: `Could not open ${path}.` };
								}
							});
							if (typeof loaded.base64 === "string" && loaded.mime === "application/pdf") {
								pdfBase64 = loaded.base64;
							} else if (typeof loaded.text === "string") {
								text = loaded.text;
							} else {
								text = loaded.error ?? `Could not open ${path}.`;
							}
						} else {
							text = `File viewer unavailable without a connected room (${path}).`;
						}
						if (pdfBase64 !== undefined) {
							yield* openDock(ctrl, threadId, {
								_tag: "DockOpen",
								kind: "pdf",
								key: path,
								title: path,
								text: "",
								pdfBase64,
							});
						} else {
							yield* openDock(ctrl, threadId, {
								_tag: "DockOpen",
								kind: "code",
								key: path,
								title: path,
								text,
							});
						}
					}),
				),
			);
		default:
			return Effect.void;
	}
}

const sha256Hex = async (file: Blob) =>
	Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer())))
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");

const upload = (ctrl: HudsonAppController, threadId: string, id: string, file: File) =>
	Effect.promise(async () => {
		const send = currentAttachmentUploader();
		if (send === undefined) {
			patchAttachment(ctrl, threadId, id, {
				state: "error",
				error: "Attachments need a connected room or host.",
			});
			return;
		}
		patchAttachment(ctrl, threadId, id, { state: "uploading", progress: 0, error: undefined });
		try {
			await send(file, id, (sent) =>
				patchAttachment(ctrl, threadId, id, { progress: file.size ? sent / file.size : 1 }),
			);
			pendingFiles.delete(id);
			patchAttachment(ctrl, threadId, id, { state: "done", progress: 1 });
		} catch (error) {
			patchAttachment(ctrl, threadId, id, {
				state: "error",
				error: error instanceof Error ? error.message : "Upload failed.",
			});
		}
	});

const attachFiles = (
	ctrl: HudsonAppController,
	threadId: string,
	files: readonly unknown[],
	source: ComposerAttachment["source"],
) =>
	Effect.gen(function* () {
		const accepted = files.filter((file): file is File => file instanceof File);
		for (const file of accepted) {
			const id = yield* Effect.promise(() => sha256Hex(file));
			const role: ComposerAttachment["role"] = file.type.startsWith("image/") ? "image" : "file";
			let added = false;
			patchThread(ctrl, threadId, (thread) => {
				if (
					thread.composerAttachments.some((att) => att.id === id) ||
					thread.composerAttachments.length >= MAX_ATTACHMENTS
				)
					return thread;
				added = true;
				const tooLarge = file.size > MAX_ATTACHMENT_BYTES;
				return {
					...thread,
					composerAttachments: [
						...thread.composerAttachments,
						{
							id,
							name: file.name || "attachment",
							mediaType: file.type || "application/octet-stream",
							size: file.size,
							role,
							state: tooLarge ? "error" : "idle",
							...(tooLarge ? { error: "Files larger than 20 MB cannot be attached." } : {}),
							...(source !== undefined ? { source } : {}),
						},
					],
				};
			});
			if (!added || file.size > MAX_ATTACHMENT_BYTES) continue;
			pendingFiles.set(id, file);
			yield* upload(ctrl, threadId, id, file);
		}
	});

interface SpeechRecognitionLike {
	continuous: boolean;
	interimResults: boolean;
	lang: string;
	onresult: ((event: { resultIndex: number; results: ArrayLike<SpeechResultLike> }) => void) | null;
	onerror: ((event: { error: string }) => void) | null;
	onend: (() => void) | null;
	start(): void;
	stop(): void;
}
interface SpeechResultLike {
	readonly isFinal: boolean;
	readonly 0: { readonly transcript: string };
}

const speechRecognition = (): (new () => SpeechRecognitionLike) | undefined => {
	const win = browserWindow() as
		| (Window & {
				SpeechRecognition?: new () => SpeechRecognitionLike;
				webkitSpeechRecognition?: new () => SpeechRecognitionLike;
		  })
		| undefined;
	return win?.SpeechRecognition ?? win?.webkitSpeechRecognition;
};

const setVoice = (
	ctrl: HudsonAppController,
	threadId: string,
	patch: Partial<VoiceDictationState>,
) =>
	patchThread(ctrl, threadId, (thread) => ({
		...thread,
		composerVoice: { ...(thread.composerVoice ?? defaultVoiceState), ...patch },
	}));

const toggleVoice = (ctrl: HudsonAppController, threadId: string) =>
	Effect.sync(() => {
		const running = dictations.get(threadId);
		if (running !== undefined) {
			running.stop();
			return;
		}
		const Recognition = speechRecognition();
		if (Recognition === undefined) {
			setVoice(ctrl, threadId, {
				supported: false,
				recording: false,
				autoStopReason: "Dictation is not available in this browser.",
			});
			return;
		}
		const recognition = new Recognition();
		recognition.continuous = true;
		recognition.interimResults = true;
		recognition.lang = browserWindow()?.navigator.language ?? "en-US";
		recognition.onresult = (event) => {
			let interim = "";
			for (let index = event.resultIndex; index < event.results.length; index++) {
				const result = event.results[index];
				if (result === undefined) continue;
				const text = result[0].transcript.trim();
				if (!result.isFinal) interim += `${text} `;
				else if (text.length > 0)
					patchThread(ctrl, threadId, (thread) => ({
						...thread,
						composerDraft:
							thread.composerDraft.length === 0 || /\s$/u.test(thread.composerDraft)
								? thread.composerDraft + text
								: `${thread.composerDraft} ${text}`,
						composerCaret: undefined,
					}));
			}
			setVoice(ctrl, threadId, { transcriptPreview: interim.trim() || undefined });
		};
		recognition.onerror = (event) =>
			setVoice(ctrl, threadId, {
				autoStopReason:
					event.error === "not-allowed"
						? "Microphone access was denied."
						: event.error === "no-speech"
							? "Stopped after silence."
							: "Dictation stopped unexpectedly.",
			});
		recognition.onend = () => {
			dictations.delete(threadId);
			setVoice(ctrl, threadId, { recording: false, transcriptPreview: undefined });
		};
		dictations.set(threadId, { stop: () => recognition.stop() });
		setVoice(ctrl, threadId, { recording: true, autoStopReason: undefined });
		try {
			recognition.start();
		} catch {
			dictations.delete(threadId);
			setVoice(ctrl, threadId, {
				recording: false,
				autoStopReason: "Dictation could not start.",
			});
		}
	});

const DOCK_KINDS = [
	{ id: "log", title: "Log", region: "bottom" },
	{ id: "diff", title: "Diff", region: "inspector" },
	{ id: "code", title: "File", region: "inspector" },
	{ id: "pdf", title: "PDF", region: "inspector" },
	{ id: "mcp-app", title: "App", region: "inspector" },
	{ id: "terminal", title: "Terminal", region: "bottom" },
] as const satisfies readonly { id: string; title: string; region: "inspector" | "bottom" }[];

const dockScopeKey = (threadId: string) => `thread/${threadId}`;

function patchFromUnifiedDiff(text: string, fallbackName: string) {
	const before: string[] = [];
	const after: string[] = [];
	let fileName = fallbackName;
	for (const line of text.split("\n")) {
		if (line.startsWith("+++ ")) fileName = line.slice(4).replace(/^b\//u, "") || fileName;
		else if (line.startsWith("--- ") || line.startsWith("@@") || line.startsWith("diff ")) continue;
		else if (line.startsWith("+")) after.push(line.slice(1));
		else if (line.startsWith("-")) before.push(line.slice(1));
		else if (!line.startsWith("\\")) {
			const body = line.startsWith(" ") ? line.slice(1) : line;
			before.push(body);
			after.push(body);
		}
	}
	return { fileName, before: before.join("\n"), after: after.join("\n") };
}

const syncDock = (ctrl: HudsonAppController, threadId: string) =>
	ctrl.panelDock
		.getScope(dockScopeKey(threadId))
		.pipe(
			Effect.map((scope) =>
				patchThread(ctrl, threadId, (thread) => ({ ...thread, dockScope: scope })),
			),
		);

const revealDock = (ctrl: HudsonAppController, region: PanelRegion) =>
	Effect.suspend(() => {
		const state = ctrl.getState();
		const docked =
			region === "inspector"
				? state.layout.inspectorPlacement === "docked"
				: state.layout.bottomPlacement === "docked";
		if (!docked) return ctrl.openCompactPanel(region).pipe(Effect.asVoid);
		if ((region === "inspector" ? state.inspectorSplit : state.bottomSplit).collapsed)
			ctrl.handleSplitKey(region, "Enter");
		return Effect.void;
	});

const decodeBase64Bytes = (base64: string): Uint8Array => {
	if (typeof Buffer !== "undefined") return new Uint8Array(Buffer.from(base64, "base64"));
	const bin = atob(base64);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
};

const mutateRoom = async (
	bridge: NonNullable<ReturnType<typeof currentElementsRoomBridge>>,
	method: string,
	params: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
	const res = await bridge.fetchRoom("/room/mutate", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ requestId: crypto.randomUUID(), method, params }),
	});
	const body = (await res.json().catch(() => ({}))) as {
		result?: unknown;
		error?: unknown;
	};
	if (!res.ok) {
		throw new Error(typeof body.error === "string" ? body.error : `Host refused ${method}.`);
	}
	return (body.result ?? {}) as Record<string, unknown>;
};

const openDock = (
	ctrl: HudsonAppController,
	threadId: string,
	event: Extract<ElementsEvent, { readonly _tag: "DockOpen" }>,
) =>
	Effect.gen(function* () {
		const known = new Set((yield* ctrl.panelDock.listKinds()).map((kind) => kind.id));
		for (const kind of DOCK_KINDS)
			if (!known.has(kind.id))
				yield* ctrl.panelDock.registerKind({ ...kind, appliesTo: () => true });
		const item = `${event.kind}:${event.key}`;
		const cleanupKey = `${threadId}:${item}`;
		const openSeq = (dockOpenSeq.get(cleanupKey) ?? 0) + 1;
		dockOpenSeq.set(cleanupKey, openSeq);
		dockCleanups.get(cleanupKey)?.();
		dockCleanups.delete(cleanupKey);
		const dockAbort = new AbortController();
		dockCleanups.set(cleanupKey, () => {
			dockAbort.abort();
		});

		let entry: DockItem;
		if (event.kind === "log") {
			entry = { kind: "log", title: event.title, text: event.text };
		} else if (event.kind === "diff") {
			entry = {
				kind: "viewer",
				title: event.title,
				viewer: {
					kind: "diff",
					viewerId: `dock-${item}`,
					mode: "unified",
					...(event.before !== undefined && event.after !== undefined
						? { fileName: event.title, before: event.before, after: event.after }
						: patchFromUnifiedDiff(event.text, event.title)),
				},
			};
		} else if (event.kind === "terminal") {
			const { createTerminalViewerController } = yield* Effect.promise(
				() => import("@hudson/elements"),
			);
			if (dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq) return;
			const bridge = currentElementsRoomBridge();
			let ptyId = event.ptyId ?? `local-${event.key}`;
			let openedOnHost = false;
			if (bridge !== undefined && event.ptyId === undefined) {
				const opened = yield* Effect.promise(() =>
					mutateRoom(bridge, "terminal.open", { threadId, cols: 80, rows: 24 }).catch(() => null),
				);
				if (opened && typeof opened.terminalId === "string") {
					ptyId = opened.terminalId;
					openedOnHost = true;
				}
			} else if (bridge !== undefined && event.ptyId !== undefined) {
				openedOnHost = event.ptyId.startsWith("term_");
			}
			if (dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq) {
				if (bridge !== undefined && openedOnHost) {
					void mutateRoom(bridge, "terminal.close", { terminalId: ptyId }).catch(() => undefined);
				}
				return;
			}
			const termCtrl = createTerminalViewerController({
				viewerId: `dock-${item}`,
				ptyId,
			});
			if (event.text.length > 0) termCtrl.write(event.text);
			let detachInput: (() => void) | undefined;
			if (bridge !== undefined && openedOnHost) {
				detachInput = termCtrl.onInput((data) => {
					void mutateRoom(bridge, "terminal.write", { terminalId: ptyId, data }).catch(
						() => undefined,
					);
				});
				void (async () => {
					let seq = 0;
					let backoffMs = 250;
					const decoder = new TextDecoder("utf-8", { fatal: false });
					const applyBatch = (batch: {
						seq?: number;
						chunks?: string[];
						chunksBase64?: string[];
					}) => {
						if (typeof batch.seq === "number" && batch.seq > seq) seq = batch.seq;
						if (Array.isArray(batch.chunksBase64)) {
							for (const encoded of batch.chunksBase64) {
								if (typeof encoded !== "string" || encoded.length === 0) continue;
								const text = decoder.decode(decodeBase64Bytes(encoded), { stream: true });
								if (text.length > 0) termCtrl.write(text);
							}
						} else {
							for (const chunk of batch.chunks ?? []) {
								if (chunk.length > 0) termCtrl.write(chunk);
							}
						}
					};
					while (!dockAbort.signal.aborted) {
						try {
							const res = await bridge.fetchRoom(
								`/room/terminal?id=${encodeURIComponent(ptyId)}&after=${seq}`,
								{
									method: "GET",
									headers: { Accept: "text/event-stream, application/json" },
									signal: dockAbort.signal,
								},
							);
							if (!res.ok) {
								if (res.status === 429 || res.status >= 500) {
									await Effect.runPromise(Effect.sleep(`${backoffMs} millis`), {
										signal: dockAbort.signal,
									}).catch(() => undefined);
									backoffMs = Math.min(2000, backoffMs * 2);
									continue;
								}
								const tail = decoder.decode();
								if (tail.length > 0) termCtrl.write(tail);
								termCtrl.write(`\r\n[Terminal disconnected (HTTP ${res.status}).]\r\n`);
								detachInput?.();
								detachInput = undefined;
								break;
							}
							backoffMs = 250;
							const contentType = res.headers.get("content-type") ?? "";
							if (contentType.includes("text/event-stream") && res.body !== null) {
								const reader = res.body.getReader();
								const sseDecoder = new TextDecoder("utf-8", { fatal: false });
								let buffer = "";
								let remoteClosed = false;
								const handleFrame = (rawFrame: string): boolean => {
									let eventName = "message";
									const dataLines: string[] = [];
									for (const rawLine of rawFrame.split(/\r?\n/u)) {
										if (rawLine.length === 0 || rawLine.startsWith(":")) continue;
										const colon = rawLine.indexOf(":");
										const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
										const value =
											colon === -1
												? ""
												: rawLine[colon + 1] === " "
													? rawLine.slice(colon + 2)
													: rawLine.slice(colon + 1);
										if (field === "event") eventName = value;
										else if (field === "data") dataLines.push(value);
									}
									if (eventName === "closed") {
										const tail = decoder.decode();
										if (tail.length > 0) termCtrl.write(tail);
										termCtrl.write("\r\n[Terminal closed.]\r\n");
										detachInput?.();
										detachInput = undefined;
										remoteClosed = true;
										return false;
									}
									if (dataLines.length === 0) return true;
									try {
										const parsed = JSON.parse(dataLines.join("\n")) as {
											seq?: number;
											chunks?: string[];
											chunksBase64?: string[];
										};
										if (!dockAbort.signal.aborted) applyBatch(parsed);
									} catch {}
									return true;
								};
								try {
									while (!dockAbort.signal.aborted) {
										const { done, value } = await reader.read();
										if (done) break;
										buffer += sseDecoder.decode(value, { stream: true });
										for (;;) {
											const match = /\r?\n\r?\n/u.exec(buffer);
											if (!match) break;
											const frame = buffer.slice(0, match.index);
											buffer = buffer.slice(match.index + match[0].length);
											if (!handleFrame(frame)) break;
										}
										if (remoteClosed) break;
									}
									if (!remoteClosed && !dockAbort.signal.aborted) {
										buffer += sseDecoder.decode();
										if (buffer.trim().length > 0) {
											handleFrame(buffer);
										}
									}
								} finally {
									await reader.cancel().catch(() => undefined);
								}
								if (remoteClosed) break;
								continue;
							}
							const batch = (await res.json()) as {
								seq?: number;
								chunks?: string[];
								chunksBase64?: string[];
							};
							if (dockAbort.signal.aborted) break;
							applyBatch(batch);
						} catch {
							if (dockAbort.signal.aborted) break;
							await Effect.runPromise(Effect.sleep(`${backoffMs} millis`), {
								signal: dockAbort.signal,
							}).catch(() => undefined);
							backoffMs = Math.min(2000, backoffMs * 2);
						}
					}
				})();
			}
			dockCleanups.set(cleanupKey, () => {
				dockAbort.abort();
				detachInput?.();
				detachInput = undefined;
				if (bridge !== undefined && openedOnHost) {
					void mutateRoom(bridge, "terminal.close", { terminalId: ptyId }).catch(() => undefined);
				}
				termCtrl.dispose();
			});
			entry = {
				kind: "viewer",
				title: event.title,
				viewer: {
					kind: "terminal",
					viewerId: termCtrl.viewerId,
					title: event.title,
					ptyId,
					controller: termCtrl,
				},
			};
		} else if (event.kind === "pdf") {
			const { createPdfViewerController, loadBody } = yield* Effect.promise(
				() => import("@hudson/elements"),
			);
			if (dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq) return;
			const pdfCtrl = createPdfViewerController({
				viewerId: `dock-${item}`,
			});
			let disposed = false;
			const unsub = pdfCtrl.onPageCountChange((pageCount) => {
				if (disposed || dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq) return;
				patchThread(ctrl, threadId, (thread) => {
					const existing = thread.dockItems?.[item];
					if (existing?.kind !== "viewer" || existing.viewer.kind !== "pdf") return thread;
					const page = Math.max(1, Math.min(pageCount || 1, existing.viewer.page));
					if (pageCount > 0) void pdfCtrl.renderPage(page, existing.viewer.zoom);
					return {
						...thread,
						dockItems: {
							...thread.dockItems,
							[item]: {
								...existing,
								viewer: { ...existing.viewer, pageCount, page },
							},
						},
					};
				});
			});
			dockCleanups.set(cleanupKey, () => {
				disposed = true;
				dockAbort.abort();
				unsub();
				pdfCtrl.dispose();
			});
			entry = {
				kind: "viewer",
				title: event.title,
				viewer: {
					kind: "pdf",
					viewerId: pdfCtrl.viewerId,
					title: event.title,
					page: 1,
					pageCount: 0,
					zoom: 1,
					controller: pdfCtrl,
				},
			};
			const hostId = ctrl.getState().workspace.threads[threadId]?.hostId ?? "";
			void (async () => {
				try {
					let bytes: Uint8Array | undefined;
					if (event.pdfBase64 !== undefined) {
						bytes = decodeBase64Bytes(event.pdfBase64);
					} else if (event.blobHash !== undefined) {
						const raw = await loadBody(hostId, event.blobHash, dockAbort.signal);
						if (raw instanceof Uint8Array) bytes = raw;
						else if (typeof raw === "string") bytes = new TextEncoder().encode(raw);
					}
					if (disposed || dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq)
						return;
					if (bytes && bytes.byteLength > 0) {
						await pdfCtrl.loadFromBytes(bytes);
					}
				} catch (error) {
					if (disposed || dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq)
						return;
					disposed = true;
					unsub();
					pdfCtrl.dispose();
					dockCleanups.delete(cleanupKey);
					const message =
						error instanceof Error && error.message
							? error.message
							: `Could not open PDF (${event.title}).`;
					patchThread(ctrl, threadId, (thread) =>
						thread.dockItems?.[item] === undefined
							? thread
							: {
									...thread,
									dockItems: {
										...thread.dockItems,
										[item]: { kind: "log", title: event.title, text: message },
									},
								},
					);
				}
			})();
		} else if (event.kind === "mcp-app") {
			const { createMcpAppController } = yield* Effect.promise(() => import("@hudson/elements"));
			if (dockAbort.signal.aborted || dockOpenSeq.get(cleanupKey) !== openSeq) return;
			const bridge = currentElementsRoomBridge();
			const server = event.server ?? "mcp";
			const appInstanceId = event.appInstanceId ?? event.key;
			const resourceUri = event.resourceUri ?? `ui://${server}/${appInstanceId}`;
			const sandboxOrigin =
				event.sandboxOrigin ??
				ctrl.getState().workspace.threads[threadId]?.sandboxOrigin ??
				(browserWindow()?.location.origin || "https://apps.hudson.local");
			const dispatchAppCall = async (method: string, params: Readonly<Record<string, unknown>>) => {
				if (bridge === undefined) return { content: [] };
				const callId = method === "tools/call" ? crypto.randomUUID() : undefined;
				const payload =
					event.binding !== undefined ? { binding: event.binding, request: params } : params;
				const res = await mutateRoom(bridge, "apps.request", {
					threadId,
					appInstanceId,
					method,
					params: payload,
					...(callId !== undefined ? { callId } : {}),
				});
				return "result" in res ? res.result : res;
			};
			const mcpCtrl = createMcpAppController({
				viewerId: `dock-${item}`,
				resourceUri,
				title: event.title,
				sandboxOrigin,
				onToolCall: (name, args) => dispatchAppCall("tools/call", { name, arguments: args }),
				onAppRequest: (method, params) => dispatchAppCall(method, params),
			});
			dockCleanups.set(cleanupKey, () => {
				dockAbort.abort();
				mcpCtrl.dispose();
			});
			entry = {
				kind: "viewer",
				title: event.title,
				viewer: {
					kind: "mcp-app",
					viewerId: mcpCtrl.viewerId,
					title: event.title,
					server,
					controller: mcpCtrl,
				},
			};
		} else {
			entry = {
				kind: "viewer",
				title: event.title,
				viewer: {
					kind: "code",
					viewerId: `dock-${item}`,
					fileName: event.title,
					lang: event.title.split(".").pop() ?? "",
					code: event.text,
				},
			};
		}
		patchThread(ctrl, threadId, (thread) => ({
			...thread,
			dockItems: { ...thread.dockItems, [item]: entry },
		}));
		yield* ctrl.panelDock.openOwner(dockScopeKey(threadId), {
			kind: event.kind,
			item,
			focus: true,
		});
		yield* syncDock(ctrl, threadId);
		yield* revealDock(
			ctrl,
			DOCK_KINDS.find((kind) => kind.id === event.kind)?.region ?? "inspector",
		);
	});

const runComposerQueueOp = (
	ctrl: HudsonAppController,
	threadId: string,
	event: Extract<ElementsEvent, { readonly _tag: "ComposerQueueOp" }>,
) =>
	Effect.gen(function* () {
		const thread = ctrl.getState().workspace.threads[threadId];
		const existing = thread?.composerQueuedInputs.find(
			(item) => item.requestId === event.requestId,
		);
		const bridge = currentElementsRoomBridge();
		if (event.op === "withdraw") {
			const local = yield* ctrl.outbox
				.cancel(event.requestId)
				.pipe(Effect.catch(() => Effect.succeed({ cancelled: false, record: null })));
			if (!local.cancelled && bridge !== undefined) {
				yield* Effect.promise(() =>
					bridge
						.fetchRoom("/room/queue", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ action: "cancel", requestId: event.requestId }),
						})
						.catch(() => undefined),
				);
			}
			patchThread(ctrl, threadId, (current) => ({
				...current,
				composerQueuedInputs: current.composerQueuedInputs.filter(
					(item) => item.requestId !== event.requestId,
				),
			}));
			return;
		}
		if (event.op === "edit") {
			if (event.nextText !== undefined) {
				const trimmed = event.nextText.trim();
				if (trimmed.length === 0) return;
				const pending = yield* ctrl.outbox
					.listPending()
					.pipe(Effect.catch(() => Effect.succeed([])));
				const queuedRec = pending.find(
					(rec) => rec.requestId === event.requestId && rec.status === "queued",
				);
				if (queuedRec !== undefined) {
					const parsed = JSON.parse(queuedRec.payloadJson) as Record<string, unknown>;
					const updated = yield* ctrl.outbox
						.editQueued(event.requestId, {
							...parsed,
							content: [{ type: "text", text: trimmed }],
						})
						.pipe(Effect.catch(() => Effect.succeed({ updated: false, record: null })));
					if (updated.updated) {
						patchThread(ctrl, threadId, (current) => ({
							...current,
							composerQueuedInputs: current.composerQueuedInputs.map((item) =>
								item.requestId === event.requestId ? { ...item, text: trimmed } : item,
							),
						}));
						return;
					}
				}
				if (bridge !== undefined) {
					const res = yield* Effect.promise(async () => {
						const r = await bridge.fetchRoom("/room/queue", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								action: "edit",
								requestId: event.requestId,
								text: trimmed,
							}),
						});
						return r.ok
							? ((await r.json().catch(() => null)) as Record<string, unknown> | null)
							: null;
					});
					const nextId = typeof res?.requestId === "string" ? res.requestId : event.requestId;
					patchThread(ctrl, threadId, (current) => ({
						...current,
						composerQueuedInputs: current.composerQueuedInputs.map((item) =>
							item.requestId === event.requestId
								? { ...item, requestId: nextId, text: trimmed }
								: item,
						),
					}));
				}
				return;
			}
			const local = yield* ctrl.outbox
				.cancel(event.requestId)
				.pipe(Effect.catch(() => Effect.succeed({ cancelled: false, record: null })));
			if (!local.cancelled && bridge !== undefined) {
				yield* Effect.promise(() =>
					bridge
						.fetchRoom("/room/queue", {
							method: "POST",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ action: "cancel", requestId: event.requestId }),
						})
						.catch(() => undefined),
				);
			}
			patchThread(ctrl, threadId, (current) => ({
				...current,
				composerDraft: existing?.text ?? current.composerDraft,
				composerCaret: (existing?.text ?? current.composerDraft).length,
				composerAttachments: existing?.attachments
					? [...existing.attachments]
					: current.composerAttachments,
				composerQueuedInputs: current.composerQueuedInputs.filter(
					(item) => item.requestId !== event.requestId,
				),
			}));
			return;
		}
		const local = yield* ctrl.outbox
			.cancel(event.requestId)
			.pipe(Effect.catch(() => Effect.succeed({ cancelled: false, record: null })));
		patchThread(ctrl, threadId, (current) => ({
			...current,
			composerQueuedInputs: current.composerQueuedInputs.filter(
				(item) => item.requestId !== event.requestId,
			),
		}));
		if (local.cancelled && existing !== undefined) {
			patchThread(ctrl, threadId, (current) => ({
				...current,
				composerDraft: existing.text,
				composerAttachments: [...existing.attachments],
			}));
			yield* ctrl.submitComposer(threadId, "steer");
		} else if (!local.cancelled && bridge !== undefined && existing !== undefined) {
			yield* Effect.promise(() =>
				bridge
					.fetchRoom("/room/queue", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							action: "send_now",
							requestId: event.requestId,
							text: existing.text,
						}),
					})
					.catch(() => undefined),
			);
		}
	});

export function runElementsEvent(
	ctrl: HudsonAppController,
	threadId: string,
	event: ElementsEvent,
): Effect.Effect<void, unknown> {
	switch (event._tag) {
		case "UiSpecAction":
			return uiSpecAction(ctrl, threadId, event.action, event.params);
		case "ComposerUi":
			return Effect.sync(() =>
				patchThread(ctrl, threadId, (thread) => ({ ...thread, ...composerUi(event) })),
			);
		case "ComposerFiles":
			return Effect.sync(() =>
				patchThread(ctrl, threadId, (thread) => ({ ...thread, composerDropActive: false })),
			).pipe(Effect.andThen(attachFiles(ctrl, threadId, event.files, event.source)));
		case "ComposerAttachmentOp": {
			const file = pendingFiles.get(event.id);
			if (event.op === "retry")
				return file === undefined ? Effect.void : upload(ctrl, threadId, event.id, file);
			return Effect.sync(() => {
				pendingFiles.delete(event.id);
				patchThread(ctrl, threadId, (thread) => ({
					...thread,
					composerAttachments: thread.composerAttachments.filter((att) => att.id !== event.id),
				}));
			});
		}
		case "DockOpen":
			return openDock(ctrl, threadId, event);
		case "DockSelect":
			return ctrl.panelDock
				.selectTab(dockScopeKey(threadId), event.region, event.tabKey, true)
				.pipe(
					Effect.andThen(syncDock(ctrl, threadId)),
					Effect.andThen(revealDock(ctrl, event.region)),
				);
		case "DockClose": {
			const scope = ctrl.getState().workspace.threads[threadId]?.dockScope;
			const activeKey = scope?.visible[event.region];
			const closing = scope?.tabs.find(
				(tab) => tab.key === activeKey && tab.region === event.region,
			);
			if (closing?.item !== undefined) {
				const cleanupKey = `${threadId}:${closing.item}`;
				dockOpenSeq.set(cleanupKey, (dockOpenSeq.get(cleanupKey) ?? 0) + 1);
				dockCleanups.get(cleanupKey)?.();
				dockCleanups.delete(cleanupKey);
			}
			return ctrl.panelDock
				.closeTab(dockScopeKey(threadId), event.region)
				.pipe(Effect.andThen(syncDock(ctrl, threadId)));
		}
		case "ComposerVoice":
			return event.op === "consent"
				? Effect.sync(() => setVoice(ctrl, threadId, { cloudConsent: "cloud-consented" }))
				: toggleVoice(ctrl, threadId);
		case "ComposerQueueOp":
			return runComposerQueueOp(ctrl, threadId, event);
	}
}
