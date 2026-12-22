import { resolveRepositoryRef } from "@hudson/agent/scm";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import {
	BranchProtectionRequired,
	CheckRuns,
	CommitStatuses,
	GitLabApprovals,
	GitLabCommitStatuses,
	GitLabDiscussion,
	GitLabDiscussions,
	GitLabJobs,
	GitLabMerged,
	GitLabMergeRequest,
	GitLabMergeRequests,
	GitLabPipelines,
	GitLabProject,
	GitLabUsers,
	GraphReply,
	Merged,
	Pull,
	Pulls,
	Repository,
	Reviews,
	ReviewThreads,
	ThreadParent,
} from "./runner-forge-schemas.ts";

const REQUEST_TIMEOUT_MS = 30_000;
const PAGE = 100;
const LOOPBACK = new Set(["127.0.0.1", "[::1]", "localhost"]);
const FAILED_CHECK = new Set(["failure", "timed_out", "cancelled", "action_required"]);

type ForgeFailureReason =
	| "authentication_required"
	| "permission_denied"
	| "not_found"
	| "rejected"
	| "rate_limited"
	| "unavailable"
	| "invalid_response"
	| "head_changed";

export class ForgeFailure extends Data.TaggedError("ForgeFailure")<{
	readonly reason: ForgeFailureReason;
	readonly message: string;
	readonly ambiguous: boolean;
}> {}

export interface ForgeBinding {
	readonly provider: "github" | "gitlab";
	readonly host: string;
	readonly owner: string;
	readonly name: string;
	readonly api: string;
	readonly graphql: string;
}

export interface ForgeSection {
	readonly provider?: string;
	readonly api?: string;
}

export interface ChangeRequest {
	readonly number: number;
	readonly url: string;
	readonly title: string;
	readonly state: string;
	readonly draft: boolean;
	readonly head: { readonly ref: string; readonly sha: string };
	readonly base: string;
}

const failure = (reason: ForgeFailureReason, message: string, ambiguous = false) =>
	new ForgeFailure({ reason, message, ambiguous });

export const resolveForgeBinding = (
	workspace: string,
	remote: string | undefined,
	section: ForgeSection,
): Effect.Effect<ForgeBinding | undefined, ForgeFailure> =>
	Effect.gen(function* () {
		if (remote === undefined) return undefined;
		const requested = section.provider;
		if (requested !== undefined && requested !== "github" && requested !== "gitlab")
			return yield* failure(
				"unavailable",
				`The [forge] provider in .hudson/workspace.toml must be "github" or "gitlab", not "${requested}".`,
			);
		const locate = (providers?: ReadonlyMap<string, "github" | "gitlab">) =>
			resolveRepositoryRef({
				checkout: workspace,
				localIdentity: workspace,
				remote,
				...(providers ? { providers } : {}),
			}).pipe(Effect.mapError((error) => failure("unavailable", error.message)));
		const plain = yield* locate();
		const ref =
			requested !== undefined && plain.host !== ""
				? yield* locate(new Map([[plain.host, requested]]))
				: plain;
		if (ref.provider === "generic-git" || !ref.owner || !ref.name || !ref.remoteUrl)
			return undefined;
		const scheme = new URL(ref.remoteUrl).protocol === "http:" ? "http:" : "https:";
		const api = (
			section.api ??
			(ref.provider === "gitlab"
				? `${scheme}//${ref.host}/api/v4`
				: ref.host === "github.com"
					? "https://api.github.com"
					: `${scheme}//${ref.host}/api/v3`)
		).replace(/\/+$/u, "");
		const parsed = URL.parse(api);
		if (
			parsed === null ||
			!(
				parsed.protocol === "https:" ||
				(parsed.protocol === "http:" && LOOPBACK.has(parsed.hostname))
			) ||
			parsed.username !== "" ||
			parsed.password !== ""
		)
			return yield* failure(
				"unavailable",
				"The forge API base must be an https URL without credentials.",
			);
		return {
			provider: ref.provider,
			host: ref.host,
			owner: ref.owner,
			name: ref.name,
			api,
			graphql:
				api.endsWith("/api/v3") || api.endsWith("/api/v4")
					? `${api.slice(0, -2)}graphql`
					: `${api}/graphql`,
		};
	});

const DRAFT_PREFIX_RE = /^(?:Draft:|WIP:|\[Draft\]|\(Draft\))\s*/iu;

const stripDraftPrefix = (title: string) => {
	let next = title.trimStart();
	while (DRAFT_PREFIX_RE.test(next)) next = next.replace(DRAFT_PREFIX_RE, "");
	return next;
};

const formatErrorValue = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) return value.map(formatErrorValue).filter(Boolean).join("; ");
	if (value !== null && typeof value === "object") {
		const entries = Object.entries(value as Record<string, unknown>)
			.map(([k, v]) => {
				const f = formatErrorValue(v);
				return f === "" ? "" : `${k}: ${f}`;
			})
			.filter(Boolean);
		return entries.length > 0 ? entries.join("; ") : JSON.stringify(value);
	}
	return value === null || value === undefined ? "" : String(value);
};

const extractErrorDetail = (text: string): string => {
	try {
		const p = JSON.parse(text) as {
			message?: unknown;
			error_description?: unknown;
			error?: unknown;
		};
		if (p.message !== undefined) return formatErrorValue(p.message);
		if (typeof p.error_description === "string") return p.error_description;
		return typeof p.error === "string" ? p.error : "";
	} catch {
		return "";
	}
};

const REVIEW_THREADS =
	"query($owner:String!,$name:String!,$n:Int!,$after:String){repository(owner:$owner,name:$name){pullRequest(number:$n){headRefOid mergeQueueEntry{position state enqueuedAt} timelineItems(last:5,itemTypes:[REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{... on RemovedFromMergeQueueEvent{reason createdAt}}} reviewThreads(first:10,after:$after){nodes{id isResolved path line comments(first:10){nodes{id body author{login}} pageInfo{hasNextPage}}} pageInfo{hasNextPage endCursor}}}}}";
const THREAD_PARENT =
	"query($id:ID!){node(id:$id){... on PullRequestReviewThread{pullRequest{number repository{nameWithOwner}}}}}";
const tail = (v: string) =>
	v.replace(/\r\n?/gu, "\n").trimEnd().split("\n").slice(-60).join("\n").slice(-32_000);
const statusFailure = (status: number, detail: string, ambiguous: boolean) => {
	const s = detail === "" ? "" : ` ${detail}`;
	if (status === 401)
		return failure("authentication_required", `The forge refused the stored login (401).${s}`);
	if (status === 403)
		return failure("permission_denied", `The forge denied this request (403).${s}`);
	if (status === 404) return failure("not_found", `The forge has no such resource (404).${s}`);
	if (status === 429) return failure("rate_limited", `The forge rate limit was reached (429).${s}`);
	if (status >= 500) return failure("unavailable", `The forge answered ${status}.${s}`, ambiguous);
	return failure("rejected", `The forge rejected the request (${status}).${s}`);
};

interface ForgeCheck {
	readonly name: string;
	readonly status: string;
	readonly detailsUrl?: string;
	readonly log?: string;
}

interface ForgeReview {
	readonly id?: string;
	readonly author: string;
	readonly state: string;
	readonly body?: string;
}

type MergeQueueState =
	| { readonly status: "none" }
	| {
			readonly status: "queued";
			readonly position: number | null;
			readonly entryState: string;
			readonly enqueuedAt: string;
	  }
	| { readonly status: "ejected"; readonly reason: string; readonly at: string };

interface ForgeReviewThread {
	readonly id: string;
	readonly path?: string;
	readonly line?: number;
	readonly comments: readonly {
		readonly id: string;
		readonly author: string;
		readonly body: string;
	}[];
	readonly moreComments?: true;
}

interface ChangeRequestDetails extends ChangeRequest {
	readonly description: string;
	readonly conflict: boolean;
	readonly checks: readonly ForgeCheck[];
	readonly reviews: readonly ForgeReview[];
	readonly unresolvedThreads: readonly ForgeReviewThread[];
	readonly requiredChecks?: readonly string[];
	readonly mergeQueue?: MergeQueueState;
}

export interface ForgeClient {
	readonly scrub: (value: string) => string;
	readonly webUrl: (number: number) => string;
	readonly defaultBranch: Effect.Effect<string, ForgeFailure>;
	readonly openFor: (branch: string, base: string) => Effect.Effect<ChangeRequest[], ForgeFailure>;
	readonly create: (input: {
		readonly branch: string;
		readonly base: string;
		readonly title: string;
		readonly body: string;
		readonly draft: boolean;
	}) => Effect.Effect<ChangeRequest, ForgeFailure>;
	readonly edit: (
		number: number,
		fields: { readonly title?: string; readonly body?: string },
	) => Effect.Effect<ChangeRequest, ForgeFailure>;
	readonly read: (number: number) => Effect.Effect<ChangeRequestDetails, ForgeFailure>;
	readonly threadBelongs: (number: number, thread: string) => Effect.Effect<boolean, ForgeFailure>;
	readonly comment: (
		number: number,
		input: {
			readonly body?: string;
			readonly thread?: string;
			readonly replyTo?: string;
			readonly resolve?: boolean;
		},
	) => Effect.Effect<void, ForgeFailure>;
	readonly update: (
		number: number,
		input: {
			readonly title?: string;
			readonly body?: string;
			readonly ready?: boolean;
			readonly reviewers?: readonly string[];
			readonly labels?: readonly string[];
		},
	) => Effect.Effect<ChangeRequest, ForgeFailure>;
	readonly merge: (
		number: number,
		method: "squash" | "merge" | "rebase",
		auto: boolean,
	) => Effect.Effect<
		{ readonly merged: boolean; readonly autoMerge: boolean; readonly head: string },
		ForgeFailure
	>;
}

export const makeForgeClient = (binding: ForgeBinding, token: string): ForgeClient => {
	const root = `/repos/${encodeURIComponent(binding.owner)}/${encodeURIComponent(binding.name)}`;
	const scrub = (value: string) =>
		(token === "" ? value : value.replaceAll(token, "[REDACTED]"))
			.replace(
				/\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{80,}|gl(?:pat|oas|ptt|rt)-[A-Za-z0-9_-]{20,})/gu,
				"[REDACTED]",
			)
			.replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/giu, "$1");

	const performFetch = (
		url: string,
		method: string,
		body: unknown,
		write: boolean,
		accept: string,
		allowMissing = false,
	) =>
		Effect.tryPromise({
			try: async (signal) => {
				const response = await fetch(url, {
					method,
					headers: {
						Accept: accept,
						Authorization: `Bearer ${token}`,
						"User-Agent": "hudson",
						...(binding.provider === "github" ? { "X-GitHub-Api-Version": "2022-11-28" } : {}),
						...(body === undefined ? {} : { "Content-Type": "application/json" }),
					},
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
					signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
					redirect: "error",
				});
				const text = await response.text();
				if (!response.ok) {
					if (allowMissing && (response.status === 404 || response.status === 403))
						return { headers: response.headers, text: "" };
					const detail = scrub(extractErrorDetail(text)).slice(0, 500);
					throw statusFailure(response.status, detail, write);
				}
				return { headers: response.headers, text };
			},
			catch: (error) =>
				error instanceof ForgeFailure
					? error
					: failure(
							"unavailable",
							`The forge could not be reached: ${scrub(error instanceof Error ? error.message : String(error))}`,
							write,
						),
		});

	const parseJson = (text: string, write: boolean): Effect.Effect<unknown, ForgeFailure> =>
		Effect.try({
			try: () => (text.trim() === "" ? null : (JSON.parse(text) as unknown)),
			catch: () =>
				failure("invalid_response", "The forge answered with something that is not JSON.", write),
		});

	const send = (url: string, method: string, body: unknown, write: boolean) =>
		performFetch(
			url,
			method,
			body,
			write,
			binding.provider === "github" ? "application/vnd.github+json" : "application/json",
		).pipe(Effect.flatMap((res) => parseJson(res.text, write)));

	const sendText = (url: string) =>
		performFetch(url, "GET", undefined, false, "text/plain, */*", true).pipe(
			Effect.map((res) => res.text),
		);

	const decode =
		<S extends Schema.Top & { DecodingServices: never }>(schema: S, write: boolean) =>
		(value: unknown) =>
			Schema.decodeUnknownEffect(schema)(value).pipe(
				Effect.mapError(() =>
					failure("invalid_response", "The forge answered in an unexpected shape.", write),
				),
			);

	const rest = <S extends Schema.Top & { DecodingServices: never }>(
		schema: S,
		method: "GET" | "POST" | "PATCH" | "PUT",
		path: string,
		body?: unknown,
	) => {
		const write = method !== "GET";
		return send(`${binding.api}${path}`, method, body, write).pipe(
			Effect.flatMap(decode(schema, write)),
		);
	};

	const sendPage = <S extends Schema.Top & { DecodingServices: never }>(schema: S, path: string) =>
		performFetch(`${binding.api}${path}`, "GET", undefined, false, "application/json").pipe(
			Effect.flatMap((res) =>
				parseJson(res.text, false).pipe(
					Effect.flatMap(decode(schema, false)),
					Effect.map((data) => ({ data, nextPage: res.headers.get("x-next-page") })),
				),
			),
		);

	const graph = <S extends Schema.Top & { DecodingServices: never }>(
		schema: S,
		query: string,
		variables: Readonly<Record<string, unknown>>,
		write: boolean,
	) =>
		send(binding.graphql, "POST", { query, variables }, write).pipe(
			Effect.flatMap(decode(GraphReply, write)),
			Effect.flatMap((reply) =>
				reply.errors && reply.errors.length > 0
					? Effect.fail(
							failure(
								"rejected",
								`The forge rejected the operation: ${scrub(reply.errors.map((error) => error.message).join("; "))}`,
							),
						)
					: decode(schema, write)(reply.data),
			),
		);

	const pages = <A>(load: (page: number) => Effect.Effect<readonly A[], ForgeFailure>) =>
		Effect.gen(function* () {
			const rows: A[] = [];
			for (let page = 1; ; page++) {
				const chunk = yield* load(page);
				rows.push(...chunk);
				if (chunk.length < PAGE) return rows;
			}
		});

	const gitlabPages = <A>(
		load: (
			page: number,
		) => Effect.Effect<
			{ readonly data: readonly A[]; readonly nextPage: string | null },
			ForgeFailure
		>,
	) =>
		Effect.gen(function* () {
			const rows: A[] = [];
			for (let page = 1; ; page++) {
				const { data, nextPage } = yield* load(page);
				rows.push(...data);
				if (nextPage !== null) {
					const trimmed = nextPage.trim();
					if (trimmed === "") return rows;
					const parsed = Number.parseInt(trimmed, 10);
					if (!Number.isSafeInteger(parsed) || parsed <= page) return rows;
					page = parsed - 1;
				} else if (data.length < PAGE) {
					return rows;
				}
			}
		});

	const sequence = <A>(steps: readonly Effect.Effect<A, ForgeFailure>[]) =>
		Effect.gen(function* () {
			let wrote = false;
			for (const step of steps) {
				yield* step.pipe(
					Effect.mapError((error) =>
						wrote && !error.ambiguous
							? failure(
									error.reason,
									`${error.message} Earlier parts of this change were already applied.`,
									true,
								)
							: error,
					),
				);
				wrote = true;
			}
		});

	if (binding.provider === "gitlab") {
		const projectRoot = `/projects/${encodeURIComponent(`${binding.owner}/${binding.name}`)}`;
		const isDraft = (mr: typeof GitLabMergeRequest.Type) =>
			(mr.draft ?? mr.work_in_progress ?? false) || DRAFT_PREFIX_RE.test(mr.title);
		const headShaOf = (mr: typeof GitLabMergeRequest.Type) =>
			(mr.sha || mr.diff_refs?.head_sha) ?? "";
		const toGitLabRequest = (mr: typeof GitLabMergeRequest.Type): ChangeRequest => ({
			number: mr.iid,
			url: mr.web_url,
			title: mr.title,
			state: mr.state === "opened" ? "open" : mr.state,
			draft: isDraft(mr),
			head: { ref: mr.source_branch, sha: headShaOf(mr) },
			base: mr.target_branch,
		});
		const normalizeStatus = (status: string, allowFailure?: boolean | null) =>
			status === "failed"
				? allowFailure
					? "neutral"
					: "failure"
				: status === "canceled"
					? "cancelled"
					: status;
		const mergeRequest = (number: number) =>
			rest(GitLabMergeRequest, "GET", `${projectRoot}/merge_requests/${number}`);
		const resolveReviewerId = (username: string) =>
			Effect.gen(function* () {
				const target = username.toLowerCase();
				const users = yield* rest(
					GitLabUsers,
					"GET",
					`/users?${new URLSearchParams({ username })}`,
				).pipe(
					Effect.catchTag("ForgeFailure", (error) =>
						error.reason === "not_found" || error.reason === "permission_denied"
							? Effect.succeed([] as typeof GitLabUsers.Type)
							: Effect.fail(error),
					),
				);
				const direct = users.find((user) => user.username.toLowerCase() === target);
				if (direct) return direct.id;
				const members = yield* gitlabPages((page) =>
					sendPage(
						GitLabUsers,
						`${projectRoot}/members/all?${new URLSearchParams({
							query: username,
							per_page: String(PAGE),
							page: String(page),
						})}`,
					),
				).pipe(
					Effect.catchTag("ForgeFailure", (error) =>
						error.reason === "not_found" || error.reason === "permission_denied"
							? Effect.succeed([] as typeof GitLabUsers.Type)
							: Effect.fail(error),
					),
				);
				const member = members.find((user) => user.username.toLowerCase() === target);
				if (!member) return yield* failure("not_found", `The forge has no user "${username}".`);
				return member.id;
			});

		return {
			scrub,
			webUrl: (number) =>
				`${new URL(binding.api).protocol}//${binding.host}/${binding.owner}/${binding.name}/-/merge_requests/${number}`,
			defaultBranch: rest(GitLabProject, "GET", projectRoot).pipe(
				Effect.flatMap((project) =>
					project.default_branch
						? Effect.succeed(project.default_branch)
						: Effect.fail(failure("not_found", "The repository has no default branch yet.")),
				),
			),
			openFor: (branch, base) =>
				gitlabPages((page) =>
					sendPage(
						GitLabMergeRequests,
						`${projectRoot}/merge_requests?${new URLSearchParams({
							state: "opened",
							source_branch: branch,
							target_branch: base,
							per_page: String(PAGE),
							page: String(page),
						})}`,
					),
				).pipe(
					Effect.map((found) =>
						found
							.filter((row) => row.source_branch === branch && row.target_branch === base)
							.map(toGitLabRequest),
					),
				),
			create: (input) =>
				rest(GitLabMergeRequest, "POST", `${projectRoot}/merge_requests`, {
					source_branch: input.branch,
					target_branch: input.base,
					title:
						input.draft && !DRAFT_PREFIX_RE.test(input.title)
							? `Draft: ${input.title}`
							: input.title,
					description: input.body,
				}).pipe(Effect.map(toGitLabRequest)),
			edit: (number, fields) =>
				rest(GitLabMergeRequest, "PUT", `${projectRoot}/merge_requests/${number}`, {
					...(fields.title !== undefined ? { title: fields.title } : {}),
					...(fields.body !== undefined ? { description: fields.body } : {}),
				}).pipe(Effect.map(toGitLabRequest)),
			read: (number) =>
				Effect.gen(function* () {
					const current = yield* mergeRequest(number);
					const headSha = headShaOf(current);
					const headPipelineId =
						current.head_pipeline &&
						(current.head_pipeline.sha === undefined ||
							current.head_pipeline.sha === null ||
							headSha === "" ||
							current.head_pipeline.sha === headSha)
							? current.head_pipeline.id
							: undefined;
					const pipelineId =
						headPipelineId !== undefined
							? headPipelineId
							: yield* rest(
									GitLabPipelines,
									"GET",
									`${projectRoot}/merge_requests/${number}/pipelines?per_page=${PAGE}`,
								).pipe(
									Effect.map((pipelines) =>
										headSha === ""
											? pipelines[0]?.id
											: pipelines.find((pipeline) => pipeline.sha === headSha)?.id,
									),
								);
					const checks: ForgeCheck[] = [];
					const seenChecks = new Set<string>();
					if (pipelineId !== undefined) {
						const jobs = yield* gitlabPages((page) =>
							sendPage(
								GitLabJobs,
								`${projectRoot}/pipelines/${pipelineId}/jobs?per_page=${PAGE}&page=${page}`,
							),
						);
						for (const job of jobs) {
							const status = normalizeStatus(job.status, job.allow_failure);
							const rawLog = FAILED_CHECK.has(status)
								? scrub(yield* sendText(`${binding.api}${projectRoot}/jobs/${job.id}/trace`))
								: "";
							seenChecks.add(job.name);
							checks.push({
								name: job.name,
								status,
								...(job.web_url ? { detailsUrl: job.web_url } : {}),
								...(FAILED_CHECK.has(status) && rawLog.trim() !== "" ? { log: tail(rawLog) } : {}),
							});
						}
					}
					if (headSha !== "") {
						const statuses = yield* gitlabPages((page) =>
							sendPage(
								GitLabCommitStatuses,
								`${projectRoot}/repository/commits/${encodeURIComponent(headSha)}/statuses?per_page=${PAGE}&page=${page}`,
							),
						).pipe(
							Effect.catchTag("ForgeFailure", (error) =>
								error.reason === "not_found"
									? Effect.succeed([] as typeof GitLabCommitStatuses.Type)
									: Effect.fail(error),
							),
						);
						for (const item of statuses) {
							if (seenChecks.has(item.name)) continue;
							seenChecks.add(item.name);
							const status = normalizeStatus(item.status, item.allow_failure);
							const desc = item.description ? scrub(item.description) : "";
							checks.push({
								name: item.name,
								status,
								...(item.target_url ? { detailsUrl: item.target_url } : {}),
								...(FAILED_CHECK.has(status) && desc.trim() !== "" ? { log: tail(desc) } : {}),
							});
						}
					}
					const approvals = yield* rest(
						GitLabApprovals,
						"GET",
						`${projectRoot}/merge_requests/${number}/approvals`,
					).pipe(
						Effect.catchTag("ForgeFailure", (error) =>
							error.reason === "not_found"
								? Effect.succeed({ approved_by: [] as typeof GitLabApprovals.Type.approved_by })
								: Effect.fail(error),
						),
					);
					const reviews: ForgeReview[] = approvals.approved_by.map((entry) => ({
						id: `gl:approval:${entry.user.username}`,
						author: entry.user.username,
						state: "APPROVED",
					}));
					for (const reviewer of current.reviewers ?? [])
						if (reviewer.state === "requested_changes" || reviewer.state === "changes_requested")
							reviews.push({
								id: `gl:changes:${reviewer.username}`,
								author: reviewer.username,
								state: "CHANGES_REQUESTED",
							});
					const discussions = yield* gitlabPages((page) =>
						sendPage(
							GitLabDiscussions,
							`${projectRoot}/merge_requests/${number}/discussions?per_page=${PAGE}&page=${page}`,
						),
					);
					const unresolvedThreads: ForgeReviewThread[] = [];
					for (const discussion of discussions) {
						const humanNotes = discussion.notes.filter((note) => note.system !== true);
						if (humanNotes.length === 0) continue;
						if (humanNotes.some((note) => note.resolvable === true)) {
							if (humanNotes.some((note) => note.resolvable === true && note.resolved !== true)) {
								const first = humanNotes[0];
								const path = first?.position?.new_path ?? first?.position?.old_path ?? undefined;
								const line = first?.position?.new_line ?? first?.position?.old_line ?? undefined;
								unresolvedThreads.push({
									id: discussion.id,
									...(path !== undefined && path !== "" ? { path } : {}),
									...(line !== undefined ? { line } : {}),
									comments: humanNotes.map((note) => ({
										id: String(note.id),
										author: note.author?.username ?? "ghost",
										body: note.body,
									})),
								});
							}
						} else {
							for (const note of humanNotes)
								if (note.body.trim() !== "")
									reviews.push({
										id: `gl:note:${note.id}`,
										author: note.author?.username ?? "ghost",
										state: "COMMENTED",
										body: note.body,
									});
						}
					}
					const latest = yield* mergeRequest(number);
					if (headShaOf(latest) !== headSha)
						return yield* failure(
							"head_changed",
							"The change request moved to a new head while it was being read. Read it again.",
						);
					return {
						...toGitLabRequest(current),
						description: current.description ?? "",
						conflict:
							current.has_conflicts === true ||
							current.detailed_merge_status === "conflict" ||
							current.detailed_merge_status === "conflicts",
						checks,
						reviews,
						unresolvedThreads,
					};
				}),
			threadBelongs: (number, thread) =>
				rest(
					GitLabDiscussion,
					"GET",
					`${projectRoot}/merge_requests/${number}/discussions/${encodeURIComponent(thread)}`,
				).pipe(
					Effect.map((discussion) => discussion.id === thread),
					Effect.catchTag("ForgeFailure", (error) =>
						error.reason === "not_found" ? Effect.succeed(false) : Effect.fail(error),
					),
				),
			comment: (number, input) =>
				Effect.gen(function* () {
					const body = input.body === undefined ? undefined : `${input.body}\n\nvia Hudson`;
					let replyDiscussionId: string | undefined;
					if (body !== undefined && input.replyTo !== undefined) {
						const discussions = yield* gitlabPages((page) =>
							sendPage(
								GitLabDiscussions,
								`${projectRoot}/merge_requests/${number}/discussions?per_page=${PAGE}&page=${page}`,
							),
						);
						const target = discussions.find((discussion) =>
							discussion.notes.some((note) => String(note.id) === input.replyTo),
						);
						if (!target)
							return yield* failure(
								"not_found",
								`Review comment ${input.replyTo} was not found on change request #${number}.`,
							);
						replyDiscussionId = target.id;
					}
					const discussionId = input.thread ?? replyDiscussionId;
					yield* sequence([
						...(body === undefined
							? []
							: [
									discussionId !== undefined
										? rest(
												Schema.Unknown,
												"POST",
												`${projectRoot}/merge_requests/${number}/discussions/${encodeURIComponent(discussionId)}/notes`,
												{ body },
											)
										: rest(
												Schema.Unknown,
												"POST",
												`${projectRoot}/merge_requests/${number}/notes`,
												{ body },
											),
								]),
						...(input.thread !== undefined && input.resolve !== undefined
							? [
									rest(
										Schema.Unknown,
										"PUT",
										`${projectRoot}/merge_requests/${number}/discussions/${encodeURIComponent(input.thread)}`,
										{ resolved: input.resolve },
									),
								]
							: []),
					]);
				}),
			update: (number, input) =>
				Effect.gen(function* () {
					const current = input.ready === undefined ? undefined : yield* mergeRequest(number);
					let nextTitle = input.title;
					if (input.ready !== undefined && current !== undefined) {
						const baseTitle = input.title ?? current.title;
						if (input.ready) {
							const stripped = stripDraftPrefix(baseTitle);
							if (stripped !== "" && (stripped !== current.title || input.title !== undefined))
								nextTitle = stripped;
						} else if (!DRAFT_PREFIX_RE.test(baseTitle)) {
							nextTitle = `Draft: ${baseTitle}`;
						}
					}
					let reviewerIds: number[] | undefined;
					if (input.reviewers !== undefined) {
						reviewerIds = [];
						for (const username of input.reviewers)
							reviewerIds.push(yield* resolveReviewerId(username));
					}
					const payload = {
						...(nextTitle !== undefined ? { title: nextTitle } : {}),
						...(input.body !== undefined ? { description: input.body } : {}),
						...(input.labels !== undefined ? { labels: input.labels.join(",") } : {}),
						...(reviewerIds !== undefined ? { reviewer_ids: reviewerIds } : {}),
					};
					const updated =
						Object.keys(payload).length > 0
							? yield* rest(
									GitLabMergeRequest,
									"PUT",
									`${projectRoot}/merge_requests/${number}`,
									payload,
								)
							: (current ?? (yield* mergeRequest(number)));
					return toGitLabRequest(updated);
				}),
			merge: (number, method, auto) =>
				Effect.gen(function* () {
					if (method === "rebase")
						return yield* failure(
							"rejected",
							"GitLab does not support per-merge rebase selection; rebase first or merge with merge or squash.",
						);
					const current = yield* mergeRequest(number);
					const head = headShaOf(current);
					const reply = yield* rest(
						GitLabMerged,
						"PUT",
						`${projectRoot}/merge_requests/${number}/merge`,
						{
							...(head !== "" ? { sha: head } : {}),
							squash: method === "squash",
							...(auto ? { auto_merge: true, merge_when_pipeline_succeeds: true } : {}),
						},
					);
					if (reply.state === "merged") return { merged: true, autoMerge: false, head };
					if (
						auto &&
						(reply.auto_merge_enabled === true ||
							reply.merge_when_pipeline_succeeds === true ||
							reply.state === "opened")
					)
						return { merged: false, autoMerge: true, head };
					return yield* failure("rejected", "The forge declined to merge the change request.");
				}),
		};
	}

	const toRequest = (pull: typeof Pull.Type): ChangeRequest => ({
		number: pull.number,
		url: pull.html_url,
		title: pull.title,
		state: pull.merged ? "merged" : pull.state,
		draft: pull.draft ?? false,
		head: { ref: pull.head.ref, sha: pull.head.sha },
		base: pull.base.ref,
	});

	const pull = (number: number) => rest(Pull, "GET", `${root}/pulls/${number}`);

	const webUrl = (number: number) =>
		`${new URL(binding.api).protocol}//${binding.host}/${binding.owner}/${binding.name}/pull/${number}`;

	return {
		scrub,
		webUrl,
		defaultBranch: rest(Repository, "GET", root).pipe(Effect.map((repo) => repo.default_branch)),

		openFor: (branch: string, base: string) =>
			rest(
				Pulls,
				"GET",
				`${root}/pulls?${new URLSearchParams({ head: `${binding.owner}:${branch}`, base, state: "open" })}`,
			).pipe(
				Effect.map((found) =>
					found.filter((row) => row.head.ref === branch && row.base.ref === base).map(toRequest),
				),
			),

		create: (input: {
			readonly branch: string;
			readonly base: string;
			readonly title: string;
			readonly body: string;
			readonly draft: boolean;
		}) =>
			rest(Pull, "POST", `${root}/pulls`, {
				head: input.branch,
				base: input.base,
				title: input.title,
				body: input.body,
				draft: input.draft,
			}).pipe(Effect.map(toRequest)),

		edit: (number: number, fields: { readonly title?: string; readonly body?: string }) =>
			rest(Pull, "PATCH", `${root}/pulls/${number}`, fields).pipe(Effect.map(toRequest)),

		read: (number: number) =>
			Effect.gen(function* () {
				const current = yield* pull(number);
				const checks = yield* pages((page) =>
					rest(
						CheckRuns,
						"GET",
						`${root}/commits/${encodeURIComponent(current.head.sha)}/check-runs?per_page=${PAGE}&page=${page}`,
					).pipe(Effect.map((reply) => reply.check_runs)),
				);
				const reviews = yield* pages((page) =>
					rest(Reviews, "GET", `${root}/pulls/${number}/reviews?per_page=${PAGE}&page=${page}`),
				);
				const commitStatus = yield* rest(
					CommitStatuses,
					"GET",
					`${root}/commits/${encodeURIComponent(current.head.sha)}/status`,
				).pipe(Effect.catchTag("ForgeFailure", () => Effect.succeed({ statuses: [] })));
				const requiredChecks = yield* rest(
					BranchProtectionRequired,
					"GET",
					`${root}/branches/${encodeURIComponent(current.base.ref)}/protection/required_status_checks`,
				).pipe(
					Effect.map((r) => r.contexts ?? []),
					Effect.catchTag("ForgeFailure", () => Effect.succeed([] as string[])),
				);
				const threads: {
					id: string;
					path?: string;
					line?: number;
					comments: { id: string; author: string; body: string }[];
					moreComments?: true;
				}[] = [];
				let mergeQueue: MergeQueueState = { status: "none" };
				let cursor: string | null = null;
				for (;;) {
					const page: typeof ReviewThreads.Type = yield* graph(
						ReviewThreads,
						REVIEW_THREADS,
						{ owner: binding.owner, name: binding.name, n: number, after: cursor },
						false,
					);
					const found = page.repository.pullRequest;
					if (found.headRefOid !== current.head.sha)
						return yield* failure(
							"head_changed",
							"The change request moved to a new head while it was being read. Read it again.",
						);
					if (cursor === null) {
						if (found.mergeQueueEntry) {
							mergeQueue = {
								status: "queued",
								position: found.mergeQueueEntry.position,
								entryState: found.mergeQueueEntry.state,
								enqueuedAt: found.mergeQueueEntry.enqueuedAt,
							};
						} else if (current.state === "open") {
							const ev = found.timelineItems?.nodes.findLast(
								(n) => n?.reason && n.reason.toLowerCase() !== "merged",
							);
							if (ev?.reason) {
								mergeQueue = { status: "ejected", reason: ev.reason, at: ev.createdAt ?? "" };
							}
						}
					}
					for (const thread of found.reviewThreads.nodes)
						if (!thread.isResolved)
							threads.push({
								id: thread.id,
								...(thread.path !== null ? { path: thread.path } : {}),
								...(thread.line !== null ? { line: thread.line } : {}),
								comments: thread.comments.nodes.map((comment) => ({
									id: comment.id,
									author: comment.author?.login ?? "ghost",
									body: comment.body,
								})),
								...(thread.comments.pageInfo.hasNextPage ? { moreComments: true as const } : {}),
							});
					const next = found.reviewThreads.pageInfo;
					if (!next.hasNextPage) break;
					if (next.endCursor === null || next.endCursor === cursor)
						return yield* failure(
							"invalid_response",
							"The forge returned a review thread page without a usable cursor.",
						);
					cursor = next.endCursor;
				}
				const checkItems = checks.map((check) => {
					const status = check.conclusion ?? check.status;
					const output = check.output?.text ?? check.output?.summary ?? "";
					return {
						name: check.name,
						status,
						...(check.details_url ? { detailsUrl: check.details_url } : {}),
						...(FAILED_CHECK.has(status) && output !== "" ? { log: tail(output) } : {}),
					};
				});
				const seenCheckNames = new Set(checkItems.map((c) => c.name));
				for (const s of commitStatus.statuses) {
					if (seenCheckNames.has(s.context)) continue;
					seenCheckNames.add(s.context);
					checkItems.push({
						name: s.context,
						status: s.state === "error" ? "failure" : s.state,
						...(s.target_url ? { detailsUrl: s.target_url } : {}),
						...(FAILED_CHECK.has(s.state) && s.description ? { log: tail(s.description) } : {}),
					});
				}
				return {
					...toRequest(current),
					description: current.body ?? "",
					conflict: current.mergeable_state === "dirty",
					checks: checkItems,
					reviews: reviews.map((review) => ({
						...(review.id !== undefined ? { id: String(review.id) } : {}),
						author: review.user?.login ?? "ghost",
						state: review.state,
						...(review.body ? { body: review.body } : {}),
					})),
					unresolvedThreads: threads,
					...(requiredChecks.length > 0 ? { requiredChecks } : {}),
					mergeQueue,
				};
			}),

		threadBelongs: (number: number, thread: string) =>
			graph(ThreadParent, THREAD_PARENT, { id: thread }, false).pipe(
				Effect.map(
					(reply) =>
						reply.node?.pullRequest?.number === number &&
						reply.node.pullRequest.repository.nameWithOwner.toLowerCase() ===
							`${binding.owner}/${binding.name}`.toLowerCase(),
				),
			),

		comment: (
			number: number,
			input: {
				readonly body?: string;
				readonly thread?: string;
				readonly replyTo?: string;
				readonly resolve?: boolean;
			},
		) => {
			const body = input.body === undefined ? undefined : `${input.body}\n\nvia Hudson`;
			return sequence([
				...(body === undefined
					? []
					: [
							input.thread !== undefined
								? graph(
										Schema.Unknown,
										"mutation($thread:ID!,$body:String!){addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$thread,body:$body}){comment{id}}}",
										{ thread: input.thread, body },
										true,
									)
								: input.replyTo !== undefined
									? rest(
											Schema.Unknown,
											"POST",
											`${root}/pulls/${number}/comments/${encodeURIComponent(input.replyTo)}/replies`,
											{ body },
										)
									: rest(Schema.Unknown, "POST", `${root}/issues/${number}/comments`, { body }),
						]),
				...(input.thread !== undefined && input.resolve !== undefined
					? [
							graph(
								Schema.Unknown,
								`mutation($thread:ID!){${input.resolve ? "resolveReviewThread" : "unresolveReviewThread"}(input:{threadId:$thread}){thread{id}}}`,
								{ thread: input.thread },
								true,
							),
						]
					: []),
			]);
		},

		update: (
			number: number,
			input: {
				readonly title?: string;
				readonly body?: string;
				readonly ready?: boolean;
				readonly reviewers?: readonly string[];
				readonly labels?: readonly string[];
			},
		) =>
			Effect.gen(function* () {
				const current = input.ready === undefined ? undefined : yield* pull(number);
				const fields = {
					...(input.title !== undefined ? { title: input.title } : {}),
					...(input.body !== undefined ? { body: input.body } : {}),
				};
				yield* sequence([
					...(Object.keys(fields).length > 0
						? [rest(Schema.Unknown, "PATCH", `${root}/pulls/${number}`, fields)]
						: []),
					...(input.labels !== undefined
						? [
								rest(Schema.Unknown, "PUT", `${root}/issues/${number}/labels`, {
									labels: input.labels,
								}),
							]
						: []),
					...(input.reviewers !== undefined && input.reviewers.length > 0
						? [
								rest(Schema.Unknown, "POST", `${root}/pulls/${number}/requested_reviewers`, {
									reviewers: input.reviewers,
								}),
							]
						: []),
					...(current !== undefined && (current.draft ?? false) === input.ready
						? [
								graph(
									Schema.Unknown,
									`mutation($id:ID!){${input.ready ? "markPullRequestReadyForReview" : "convertPullRequestToDraft"}(input:{pullRequestId:$id}){pullRequest{id}}}`,
									{ id: current.node_id },
									true,
								),
							]
						: []),
				]);
				return toRequest(yield* pull(number));
			}),

		merge: (number: number, method: "squash" | "merge" | "rebase", auto: boolean) =>
			Effect.gen(function* () {
				const current = yield* pull(number);
				if (auto) {
					yield* graph(
						Schema.Unknown,
						"mutation($id:ID!,$method:PullRequestMergeMethod!,$head:GitObjectID!){enablePullRequestAutoMerge(input:{pullRequestId:$id,mergeMethod:$method,expectedHeadOid:$head}){pullRequest{id}}}",
						{ id: current.node_id, method: method.toUpperCase(), head: current.head.sha },
						true,
					);
					return { merged: false, autoMerge: true, head: current.head.sha };
				}
				const done = yield* rest(Merged, "PUT", `${root}/pulls/${number}/merge`, {
					merge_method: method,
					sha: current.head.sha,
				});
				if (!done.merged)
					return yield* failure("rejected", "The forge declined to merge the change request.");
				return { merged: true, autoMerge: false, head: current.head.sha };
			}),
	};
};

export const parseChangeRequestUrl = (binding: ForgeBinding, raw: string) => {
	const url = URL.parse(raw.trim());
	if (url === null || (url.protocol !== "https:" && url.protocol !== "http:")) return undefined;
	if (url.host.toLowerCase() !== binding.host.toLowerCase()) return undefined;
	if (binding.provider === "gitlab") {
		const match = /^\/(.+?)\/(?:-\/)?merge_requests\/(\d+)\/?$/u.exec(url.pathname);
		if (
			match === null ||
			match[1]?.toLowerCase() !== `${binding.owner}/${binding.name}`.toLowerCase()
		)
			return undefined;
		const number = Number(match[2]);
		return Number.isSafeInteger(number) && number > 0 ? number : undefined;
	}
	const match = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/u.exec(url.pathname);
	if (
		match === null ||
		match[1]?.toLowerCase() !== binding.owner.toLowerCase() ||
		match[2]?.toLowerCase() !== binding.name.toLowerCase()
	)
		return undefined;
	const number = Number(match[3]);
	return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};
