import * as Schema from "effect/Schema";

export const Pull = Schema.Struct({
	number: Schema.Int,
	html_url: Schema.String,
	state: Schema.String,
	title: Schema.String,
	body: Schema.NullOr(Schema.String),
	node_id: Schema.String,
	draft: Schema.optionalKey(Schema.Boolean),
	merged: Schema.optionalKey(Schema.Boolean),
	mergeable_state: Schema.optionalKey(Schema.NullOr(Schema.String)),
	head: Schema.Struct({ ref: Schema.String, sha: Schema.String }),
	base: Schema.Struct({ ref: Schema.String }),
});
export const Pulls = Schema.Array(Pull);
export const Repository = Schema.Struct({ default_branch: Schema.String });
export const CheckRuns = Schema.Struct({
	check_runs: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			status: Schema.String,
			conclusion: Schema.NullOr(Schema.String),
			details_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
			output: Schema.optionalKey(
				Schema.Struct({
					summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
					text: Schema.optionalKey(Schema.NullOr(Schema.String)),
				}),
			),
		}),
	),
});
export const Reviews = Schema.Array(
	Schema.Struct({
		id: Schema.optionalKey(Schema.Union([Schema.Int, Schema.String])),
		state: Schema.String,
		body: Schema.optionalKey(Schema.NullOr(Schema.String)),
		user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
	}),
);
export const CommitStatuses = Schema.Struct({
	statuses: Schema.Array(
		Schema.Struct({
			context: Schema.String,
			state: Schema.String,
			target_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
			description: Schema.optionalKey(Schema.NullOr(Schema.String)),
		}),
	),
});
export const BranchProtectionRequired = Schema.Struct({
	contexts: Schema.optionalKey(Schema.Array(Schema.String)),
});
const Author = Schema.NullOr(Schema.Struct({ login: Schema.String }));
const PageCursor = Schema.Struct({
	hasNextPage: Schema.Boolean,
	endCursor: Schema.NullOr(Schema.String),
});
export const ReviewThreads = Schema.Struct({
	repository: Schema.Struct({
		pullRequest: Schema.Struct({
			headRefOid: Schema.String,
			mergeQueueEntry: Schema.optionalKey(
				Schema.NullOr(
					Schema.Struct({
						position: Schema.NullOr(Schema.Int),
						state: Schema.String,
						enqueuedAt: Schema.String,
					}),
				),
			),
			timelineItems: Schema.optionalKey(
				Schema.Struct({
					nodes: Schema.Array(
						Schema.NullOr(
							Schema.Struct({
								reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
								createdAt: Schema.optionalKey(Schema.String),
							}),
						),
					),
				}),
			),
			reviewThreads: Schema.Struct({
				nodes: Schema.Array(
					Schema.Struct({
						id: Schema.String,
						isResolved: Schema.Boolean,
						path: Schema.NullOr(Schema.String),
						line: Schema.NullOr(Schema.Int),
						comments: Schema.Struct({
							nodes: Schema.Array(
								Schema.Struct({ id: Schema.String, body: Schema.String, author: Author }),
							),
							pageInfo: Schema.Struct({ hasNextPage: Schema.Boolean }),
						}),
					}),
				),
				pageInfo: PageCursor,
			}),
		}),
	}),
});
export const ThreadParent = Schema.Struct({
	node: Schema.NullOr(
		Schema.Struct({
			pullRequest: Schema.optionalKey(
				Schema.Struct({
					number: Schema.Int,
					repository: Schema.Struct({ nameWithOwner: Schema.String }),
				}),
			),
		}),
	),
});
export const Merged = Schema.Struct({ merged: Schema.Boolean });
export const GraphReply = Schema.Struct({
	data: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
	errors: Schema.optionalKey(Schema.Array(Schema.Struct({ message: Schema.String }))),
});

export const GitLabProject = Schema.Struct({ default_branch: Schema.NullOr(Schema.String) });
export const GitLabMergeRequest = Schema.Struct({
	iid: Schema.Int,
	web_url: Schema.String,
	state: Schema.String,
	title: Schema.String,
	description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	draft: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	work_in_progress: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	source_branch: Schema.String,
	target_branch: Schema.String,
	sha: Schema.optionalKey(Schema.NullOr(Schema.String)),
	diff_refs: Schema.optionalKey(
		Schema.NullOr(Schema.Struct({ head_sha: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
	),
	has_conflicts: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	detailed_merge_status: Schema.optionalKey(Schema.NullOr(Schema.String)),
	merge_status: Schema.optionalKey(Schema.NullOr(Schema.String)),
	head_pipeline: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({ id: Schema.Int, sha: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
		),
	),
	reviewers: Schema.optionalKey(
		Schema.NullOr(
			Schema.Array(
				Schema.Struct({
					username: Schema.String,
					state: Schema.optionalKey(Schema.NullOr(Schema.String)),
				}),
			),
		),
	),
});
export const GitLabMergeRequests = Schema.Array(GitLabMergeRequest);
export const GitLabPipelines = Schema.Array(Schema.Struct({ id: Schema.Int, sha: Schema.String }));
export const GitLabJobs = Schema.Array(
	Schema.Struct({
		id: Schema.Int,
		name: Schema.String,
		status: Schema.String,
		allow_failure: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		web_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
);
export const GitLabCommitStatuses = Schema.Array(
	Schema.Struct({
		name: Schema.String,
		status: Schema.String,
		allow_failure: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
		target_url: Schema.optionalKey(Schema.NullOr(Schema.String)),
		description: Schema.optionalKey(Schema.NullOr(Schema.String)),
	}),
);
export const GitLabApprovals = Schema.Struct({
	approved_by: Schema.Array(Schema.Struct({ user: Schema.Struct({ username: Schema.String }) })),
});
const GitLabNote = Schema.Struct({
	id: Schema.Int,
	body: Schema.String,
	system: Schema.optionalKey(Schema.Boolean),
	resolvable: Schema.optionalKey(Schema.Boolean),
	resolved: Schema.optionalKey(Schema.Boolean),
	author: Schema.NullOr(Schema.Struct({ username: Schema.String })),
	position: Schema.optionalKey(
		Schema.NullOr(
			Schema.Struct({
				new_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
				old_path: Schema.optionalKey(Schema.NullOr(Schema.String)),
				new_line: Schema.optionalKey(Schema.NullOr(Schema.Int)),
				old_line: Schema.optionalKey(Schema.NullOr(Schema.Int)),
			}),
		),
	),
});
export const GitLabDiscussion = Schema.Struct({
	id: Schema.String,
	individual_note: Schema.optionalKey(Schema.Boolean),
	notes: Schema.Array(GitLabNote),
});
export const GitLabDiscussions = Schema.Array(GitLabDiscussion);
export const GitLabUsers = Schema.Array(Schema.Struct({ id: Schema.Int, username: Schema.String }));
export const GitLabMerged = Schema.Struct({
	state: Schema.String,
	auto_merge_enabled: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
	merge_when_pipeline_succeeds: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
});
