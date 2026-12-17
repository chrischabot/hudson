import { randomUUID } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join } from "node:path";
import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import {
	attempt,
	type DesktopNativeContext,
	fail,
	type NativeHandlers,
	perRequest,
	toBytes,
	writeFileAtomic,
} from "./native.ts";

const DANGEROUS_EXTENSIONS = new Set([
	".app",
	".applescript",
	".bat",
	".cmd",
	".com",
	".command",
	".cpl",
	".desktop",
	".exe",
	".hta",
	".jar",
	".js",
	".jse",
	".lnk",
	".msi",
	".pif",
	".pkg",
	".ps1",
	".scpt",
	".scr",
	".sh",
	".terminal",
	".tool",
	".vbs",
	".workflow",
	".wsf",
]);
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/iu;

function sanitizeFileName(name: string): string {
	const cleaned = [...basename(name.replace(/\\/gu, "/"))]
		.map((char) => (char.charCodeAt(0) < 0x20 || '<>:"/\\|?*'.includes(char) ? "_" : char))
		.join("")
		.replace(/^[.\s]+|[.\s]+$/gu, "")
		.slice(0, 200);
	if (cleaned.length === 0) return "download";
	return WINDOWS_RESERVED.test(cleaned) ? `_${cleaned}` : cleaned;
}

const dangerous = (path: string) => DANGEROUS_EXTENSIONS.has(extname(path).toLowerCase());

export function makeFileHandlers(ctx: DesktopNativeContext): NativeHandlers {
	const streams = new Map<
		string,
		{
			readonly windowId: string | undefined;
			readonly fd: number;
			readonly staged: string;
			readonly target: string;
		}
	>();
	const exports = perRequest();
	const abortStream = (id: string) => {
		const stream = streams.get(id);
		if (stream === undefined) return;
		streams.delete(id);
		closeSync(stream.fd);
		rmSync(stream.staged, { force: true });
	};
	ctx.onWindowClosed((windowId) => {
		for (const [id, stream] of streams) if (stream.windowId === windowId) abortStream(id);
		exports.cancelWindow(windowId);
	});
	const chooseSavePath = (windowId: string | undefined, name: string) =>
		attempt("hudson:files:save", () =>
			ctx.electron.dialog.showSaveDialog(ctx.parentWindow(windowId), {
				defaultPath: sanitizeFileName(name),
				properties: ["createDirectory", "showOverwriteConfirmation"],
			}),
		).pipe(Effect.map((result) => (result.canceled ? undefined : result.filePath)));
	const checkedPath = (channel: "hudson:files:path" | "hudson:files:reveal", payload: unknown) => {
		const path = String(payload);
		if (!isAbsolute(path) || path.includes("\0"))
			return Effect.fail(
				makePlatformError("permission_denied", "Only absolute paths can be opened.", { channel }),
			);
		return Effect.succeed(path);
	};
	return {
		"hudson:files:folder": (_payload, sender) =>
			attempt("hudson:files:folder", () =>
				ctx.electron.dialog.showOpenDialog(ctx.parentWindow(sender.windowId), {
					properties: ["openDirectory", "createDirectory"],
				}),
			).pipe(
				Effect.map((result) =>
					result.canceled || result.filePaths[0] === undefined
						? null
						: { path: result.filePaths[0] },
				),
			),
		"hudson:files:path": (payload) =>
			Effect.flatMap(checkedPath("hudson:files:path", payload), (path) =>
				Effect.try({
					try: () => realpathSync.native(path),
					catch: () =>
						makePlatformError("unavailable", "That file no longer exists.", {
							channel: "hudson:files:path",
						}),
				}).pipe(
					Effect.flatMap((canonical) =>
						dangerous(path) || dangerous(canonical)
							? Effect.fail(
									makePlatformError("permission_denied", "Hudson does not open executable files.", {
										channel: "hudson:files:path",
									}),
								)
							: attempt("hudson:files:path", () => ctx.electron.shell.openPath(canonical)).pipe(
									Effect.flatMap((error) =>
										error ? fail("hudson:files:path", error) : Effect.succeed(undefined),
									),
								),
					),
				),
			),
		"hudson:files:reveal": (payload) =>
			Effect.map(checkedPath("hudson:files:reveal", payload), (path) => {
				ctx.electron.shell.showItemInFolder(path);
				return undefined;
			}),
		"hudson:files:save": (payload, sender) => {
			const input = payload as { readonly name: string; readonly bytes: unknown };
			return Effect.flatMap(chooseSavePath(sender.windowId, input.name), (target) =>
				target === undefined
					? Effect.succeed(undefined)
					: Effect.try({
							try: () => {
								writeFileAtomic(target, toBytes(input.bytes), 0o644);
								return undefined;
							},
							catch: (error) =>
								makePlatformError("storage_failed", String(error), {
									channel: "hudson:files:save",
								}),
						}),
			);
		},
		"hudson:files:open": (payload) => {
			const input = payload as { readonly name: string; readonly bytes: unknown };
			const name = sanitizeFileName(input.name);
			if (dangerous(name))
				return Effect.fail(
					makePlatformError("permission_denied", "Hudson does not open executable files.", {
						channel: "hudson:files:open",
					}),
				);
			return attempt("hudson:files:open", async () => {
				const target = join(mkdtempSync(join(realpathSync(tmpdir()), "hudson-open-")), name);
				writeFileAtomic(target, toBytes(input.bytes));
				return ctx.electron.shell.openPath(target);
			}).pipe(
				Effect.flatMap((error) =>
					error ? fail("hudson:files:open", error) : Effect.succeed(undefined),
				),
			);
		},
		"hudson:files:thread-export": (payload, sender) => {
			const input = payload as {
				readonly id: string;
				readonly thread: string;
				readonly format: "archive" | "jsonl";
			};
			return Effect.flatMap(
				chooseSavePath(
					sender.windowId,
					`${input.thread}.${input.format === "jsonl" ? "jsonl" : "json"}`,
				),
				(target) => {
					if (target === undefined) return Effect.succeed("cancelled" as const);
					const signal = exports.begin(input.id, sender.windowId);
					const scratch = mkdtempSync(join(realpathSync(tmpdir()), "hudson-export-"));
					const staged = join(scratch, "archive.json");
					return ctx.host
						.cliJson(["export", "thread", input.thread, "--out", staged], {
							signal,
							timeoutMs: 600_000,
						})
						.pipe(
							Effect.flatMap(() =>
								Effect.try({
									try: () => {
										const archive = readFileSync(staged);
										const body =
											input.format === "jsonl"
												? new TextEncoder().encode(
														`${(
															JSON.parse(archive.toString("utf8")) as {
																readonly records: readonly {
																	readonly name: string;
																	readonly data: unknown;
																}[];
															}
														).records
															.map((record) =>
																JSON.stringify({ name: record.name, data: record.data }),
															)
															.join("\n")}\n`,
													)
												: archive;
										writeFileAtomic(target, body, 0o644);
										return "saved" as const;
									},
									catch: (error) =>
										makePlatformError("storage_failed", String(error), {
											channel: "hudson:files:thread-export",
										}),
								}),
							),
							Effect.ensuring(
								Effect.sync(() => {
									exports.end(input.id);
									rmSync(scratch, { recursive: true, force: true });
								}),
							),
						);
				},
			);
		},
		"hudson:files:stream-open": (payload, sender) =>
			Effect.flatMap(
				chooseSavePath(sender.windowId, String(payload)),
				(
					target,
				): Effect.Effect<
					{ readonly status: "cancelled" } | { readonly status: "ready"; readonly id: string },
					PlatformError
				> => {
					if (target === undefined) return Effect.succeed({ status: "cancelled" as const });
					return Effect.try({
						try: () => {
							mkdirSync(dirname(target), { recursive: true });
							const id = randomUUID();
							const staged = join(dirname(target), `.${basename(target)}.${id}.part`);
							streams.set(id, {
								windowId: sender.windowId,
								fd: openSync(staged, "wx", 0o600),
								staged,
								target,
							});
							return { status: "ready" as const, id };
						},
						catch: (error) =>
							makePlatformError("storage_failed", String(error), {
								channel: "hudson:files:stream-open",
							}),
					});
				},
			),
		"hudson:files:stream-write": (payload, sender) => {
			const input = payload as { readonly id: string; readonly chunk: unknown };
			const stream = streams.get(input.id);
			if (stream === undefined || stream.windowId !== sender.windowId)
				return fail("hudson:files:stream-write", "This file stream is not open in this window.");
			return Effect.sync(() => {
				writeSync(stream.fd, toBytes(input.chunk));
				return undefined;
			});
		},
		"hudson:files:stream-close": (payload, sender) => {
			const stream = streams.get(String(payload));
			if (stream === undefined || stream.windowId !== sender.windowId)
				return fail("hudson:files:stream-close", "This file stream is not open in this window.");
			return Effect.try({
				try: () => {
					streams.delete(String(payload));
					fsyncSync(stream.fd);
					closeSync(stream.fd);
					renameSync(stream.staged, stream.target);
					return undefined;
				},
				catch: (error) =>
					makePlatformError("storage_failed", String(error), {
						channel: "hudson:files:stream-close",
					}),
			});
		},
		"hudson:files:stream-abort": (payload) =>
			Effect.sync(() => {
				abortStream(String(payload));
				return undefined;
			}),
	};
}
