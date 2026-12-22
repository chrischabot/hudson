import { lstatSync, realpathSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import {
	settleDefaultProvidersFromEnv,
	validateProviderBeforeSave,
} from "@hudson/inference/provider-settlement";
import type {
	OnboardCheckProviderParams,
	OnboardDoctorResult,
	OnboardDoctorStepRow,
	SessionImportedRecord,
	SessionImportRequestItem,
	SessionImportSourceError,
} from "@hudson/protocol/ssp/onboarding";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { discoverImportCandidates } from "../session-import.ts";
import { kvPrefixBounds } from "../store.ts";
import { contracted, ownerOnly, type SspDeps, type SspHandlers } from "./context.ts";
import { readHostSettings } from "./settings.ts";

const IMPORT_KV_PREFIX = "session_import:";

function validateImportWorkspacePath(raw: string): string | null {
	if (raw.length === 0 || raw.includes("\0") || !isAbsolute(raw)) return null;
	if (raw.split(/[\\/]/u).some((seg) => seg === "." || seg === "..")) return null;
	try {
		const st = lstatSync(raw, { throwIfNoEntry: false });
		if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
		return realpathSync(raw);
	} catch {
		return null;
	}
}

async function probeGitHubCli(workspacePath: string | undefined): Promise<OnboardDoctorStepRow> {
	const ghPath = Bun.which("gh");
	if (ghPath === null) {
		return {
			step: "github",
			status: "warn",
			optional: true,
			detail: "GitHub CLI (gh) is not installed; PR automation stays optional.",
			command: "gh auth login",
		};
	}
	try {
		const ghStat = lstatSync(ghPath, { throwIfNoEntry: false });
		if (workspacePath && ghStat?.isSymbolicLink()) {
			const resolvedWp = resolve(workspacePath);
			if (ghPath.startsWith(resolvedWp)) {
				return {
					step: "github",
					status: "fail",
					optional: true,
					detail: "Refusing symlinked gh binary inside workspace checkout.",
				};
			}
		}
		const proc = Bun.spawn([ghPath, "repo", "view", "cli/cli", "--json", "nameWithOwner"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const code = await proc.exited;
		if (code === 0) {
			return {
				step: "github",
				status: "ok",
				optional: true,
				detail: "GitHub CLI verified read access.",
			};
		}
		return {
			step: "github",
			status: "warn",
			optional: true,
			detail: "GitHub CLI is installed but not authenticated.",
			command: "gh auth login",
		};
	} catch {
		return {
			step: "github",
			status: "warn",
			optional: true,
			detail: "GitHub CLI check did not complete.",
			command: "gh auth login",
		};
	}
}

export function makeOnboardingHandlers(deps: SspDeps): SspHandlers {
	const { dispatchSspCall, store } = deps;

	const onboardDoctor = ownerOnly(
		contracted(({ params }) =>
			Effect.gen(function* () {
				const { settings } = yield* readHostSettings(store);
				const defaultWorkspace =
					typeof params.workspace === "string" && params.workspace.trim().length > 0
						? params.workspace.trim()
						: typeof settings.defaultWorkspace === "string"
							? settings.defaultWorkspace
							: undefined;

				const [profileCount, threadCount] = yield* store
					.read((tx) => {
						const profiles = tx
							.all<{ readonly value_json: string }>(
								"SELECT value_json FROM kv WHERE key >= ? AND key < ?",
								...kvPrefixBounds("inference_profile:"),
							)
							.filter((r) => {
								try {
									return JSON.parse(r.value_json).connection === "connected";
								} catch {
									return false;
								}
							}).length;
						const threads =
							tx.get<{ readonly n: number }>(
								"SELECT COUNT(*) AS n FROM threads WHERE lifecycle != 'deleted'",
							)?.n ?? 0;
						return [profiles, threads] as const;
					})
					.pipe(Effect.mapError(mapStoreErr));

				const settled = settleDefaultProvidersFromEnv({});
				const modelReady = profileCount > 0 || settled.hasUsableProvider;
				const modelProvider: OnboardDoctorStepRow = modelReady
					? {
							step: "modelProvider",
							status: "ok",
							optional: false,
							detail:
								profileCount > 0
									? `${profileCount} connected model profile(s).`
									: `Detected ${settled.settled.map((s) => s.preset.label).join(", ")} from environment.`,
						}
					: {
							step: "modelProvider",
							status: "fail",
							optional: false,
							detail: "No model provider or API key is configured yet.",
							command: "hudson onboard provider openai --key-env OPENAI_API_KEY",
						};

				const github: OnboardDoctorStepRow =
					params.checkGithub === false
						? {
								step: "github",
								status: "warn",
								optional: true,
								detail: "GitHub check skipped.",
							}
						: yield* Effect.timeoutOption(
								Effect.tryPromise({
									try: () => probeGitHubCli(defaultWorkspace),
									catch: (error) => error,
								}).pipe(
									Effect.catch(() =>
										Effect.succeed<OnboardDoctorStepRow>({
											step: "github",
											status: "warn",
											optional: true,
											detail: "GitHub CLI check failed.",
											command: "gh auth login",
										}),
									),
								),
								Duration.seconds(10),
							).pipe(
								Effect.map((opt) =>
									Option.getOrElse(
										opt,
										() =>
											({
												step: "github",
												status: "warn",
												optional: true,
												detail: "GitHub CLI check timed out after 10s.",
												command: "gh auth login",
											}) satisfies OnboardDoctorStepRow,
									),
								),
							);

				const workspaceOk =
					defaultWorkspace !== undefined &&
					Boolean(lstatSync(defaultWorkspace, { throwIfNoEntry: false })?.isDirectory());
				const workspace: OnboardDoctorStepRow = workspaceOk
					? {
							step: "workspace",
							status: "ok",
							optional: false,
							detail: `Workspace folder ready at ${defaultWorkspace}.`,
						}
					: {
							step: "workspace",
							status: "fail",
							optional: false,
							detail: "Default workspace folder is not configured.",
							command: "hudson onboard workspace .",
						};

				const firstSession: OnboardDoctorStepRow =
					threadCount > 0
						? {
								step: "firstSession",
								status: "ok",
								optional: false,
								detail: `${threadCount} session(s) available.`,
							}
						: {
								step: "firstSession",
								status: "warn",
								optional: false,
								detail: "No initial session started yet.",
								command: 'hudson thread new --title "First session"',
							};

				const rows = [modelProvider, github, workspace, firstSession];
				const commands = rows.flatMap((r) => (r.command ? [r.command] : []));
				const ready =
					modelProvider.status === "ok" &&
					workspace.status === "ok" &&
					firstSession.status === "ok";
				return {
					ready,
					steps: { modelProvider, github, workspace, firstSession },
					rows,
					commands,
				} satisfies OnboardDoctorResult;
			}),
		),
	);

	const onboardCheckProvider = ownerOnly(
		contracted(({ params }) => {
			const input = params as OnboardCheckProviderParams;
			const resolvedKey = input.apiKey ?? (input.envVar ? process.env[input.envVar] : undefined);
			return validateProviderBeforeSave({
				presetId: input.presetId,
				...(resolvedKey !== undefined ? { apiKey: resolvedKey } : {}),
				...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
			});
		}),
	);

	const sessionImportCandidates = ownerOnly(
		contracted(({ params }) =>
			discoverImportCandidates({
				...(Array.isArray(params.sources)
					? { sources: params.sources as ("claude_code" | "codex" | "cursor")[] }
					: {}),
				...(typeof params.projectPath === "string" ? { projectPath: params.projectPath } : {}),
				...(typeof params.query === "string" ? { query: params.query } : {}),
				...(typeof params.limit === "number" ? { limit: params.limit } : {}),
				...(typeof params.offset === "number" ? { offset: params.offset } : {}),
			}),
		),
	);

	const sessionImport = ownerOnly(
		contracted(({ req, params }) =>
			Effect.gen(function* () {
				const items = params.items as readonly SessionImportRequestItem[];
				const imported: SessionImportedRecord[] = [];
				const skipped: string[] = [];
				const errors: SessionImportSourceError[] = [];
				const nowMs = yield* Clock.currentTimeMillis;

				for (const item of items) {
					const kvKey = `${IMPORT_KV_PREFIX}${item.clientThreadId}`;
					const existing = yield* store
						.read((tx) => {
							const row = tx.get<{ readonly value_json: string }>(
								"SELECT value_json FROM kv WHERE key = ?",
								kvKey,
							);
							if (!row) return null;
							const parsed = asRecord(JSON.parse(row.value_json));
							const existingThreadId = typeof parsed.threadId === "string" ? parsed.threadId : null;
							if (!existingThreadId) return null;
							const live = tx.get<{ readonly thread_id: string; readonly title: string }>(
								"SELECT thread_id, title FROM threads WHERE thread_id = ? AND lifecycle != 'deleted'",
								existingThreadId,
							);
							return live ? { threadId: live.thread_id, title: live.title } : null;
						})
						.pipe(Effect.mapError(mapStoreErr));

					if (existing) {
						imported.push({
							candidateId: item.clientThreadId,
							source: item.source,
							path: item.path,
							clientThreadId: item.clientThreadId,
							threadId: existing.threadId,
							title: existing.title,
							alreadyImported: true,
						});
						continue;
					}

					let validatedWorkspace: string | null = null;
					if (item.workspacePath !== undefined && item.workspacePath !== null) {
						validatedWorkspace = validateImportWorkspacePath(item.workspacePath);
						if (validatedWorkspace === null) {
							errors.push({
								source: item.source,
								path: item.path,
								message:
									"Invalid workspacePath: must be an existing non-symlink absolute directory",
							});
							skipped.push(item.clientThreadId);
							continue;
						}
					}

					const title =
						item.title?.trim() ||
						`Imported ${item.source.replaceAll("_", " ")} (${item.clientThreadId.slice(0, 12)})`;
					const created = yield* dispatchSspCall({
						...req,
						method: "thread.create",
						params: {
							title,
							kind: "direct",
						},
						...(req.requestId !== undefined
							? { requestId: `${req.requestId}:${item.clientThreadId}` }
							: {}),
					}).pipe(
						Effect.map((res) => asRecord(res)),
						Effect.catch((err) => {
							errors.push({
								source: item.source,
								path: item.path,
								message: err instanceof Error ? err.message : String(err),
							});
							return Effect.succeed(null);
						}),
					);

					const threadId =
						created && typeof created.threadId === "string" ? created.threadId : null;
					if (!threadId) {
						skipped.push(item.clientThreadId);
						continue;
					}

					yield* store
						.write((tx) => {
							tx.run(
								`INSERT INTO kv(key, value_json, revision, updated_ms) VALUES(?, ?, 1, ?)
								 ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, revision = kv.revision + 1, updated_ms = excluded.updated_ms`,
								kvKey,
								JSON.stringify({
									threadId,
									source: item.source,
									path: item.path,
									...(validatedWorkspace !== null ? { workspacePath: validatedWorkspace } : {}),
									importedAtMs: nowMs,
								}),
								nowMs,
							);
						})
						.pipe(Effect.mapError(mapStoreErr));

					imported.push({
						candidateId: item.clientThreadId,
						source: item.source,
						path: item.path,
						clientThreadId: item.clientThreadId,
						threadId,
						title,
						alreadyImported: false,
					});
				}

				return { imported, skipped, errors };
			}),
		),
	);

	return {
		"onboard.doctor": onboardDoctor,
		"onboard.check_provider": onboardCheckProvider,
		"session.import_candidates": sessionImportCandidates,
		"session.import": sessionImport,
	};
}
