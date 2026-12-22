import {
	asObject,
	requiredText,
	stringField,
	timestampMs,
	typedFields,
	urgencyFor,
	verifyHex,
} from "./helpers.ts";
import type { IngressRequest, SourceEvent, SourceModule, VerifiedSource } from "./types.ts";

const githubDiscussions = new Set([
	"issues",
	"issue_comment",
	"pull_request",
	"pull_request_review",
	"pull_request_review_comment",
	"merge_queue",
]);

const githubCi = new Set(["workflow_run", "check_suite", "check_run"]);

const githubFailures = new Set(["failure", "timed_out", "action_required", "startup_failure"]);

function verifyGithub(req: IngressRequest, auth: VerifiedSource, signal: AbortSignal) {
	const header = req.headers.get("X-Hub-Signature-256");
	return verifyHex(
		auth.secret,
		req.body,
		header?.startsWith("sha256=") ? header.slice(7) : null,
		signal,
	);
}

function githubDelivery(req: IngressRequest) {
	return requiredText(req.headers.get("X-GitHub-Delivery"), "X-GitHub-Delivery");
}

function githubFingerprint(event: SourceEvent) {
	const f = event.typed;
	const prefix = `gh:${f.repository ?? "global"}`;
	if (githubDiscussions.has(String(f.family)) && f.number !== undefined) {
		return `${prefix}#${f.number}`;
	}
	if (githubCi.has(String(f.family)) && f.workflow && f.branch) {
		return `${prefix}:ci:${f.workflow}@${f.branch}`;
	}
	if (f.family === "push" && f.ref) return `${prefix}:push:${f.ref}`;
	if (f.family === "deployment_status" && f.environment) {
		return `${prefix}:deploy:${f.environment}`;
	}
	return `${prefix}:${f.family}:${f.objectId ?? event.externalId}`;
}

export const github = {
	provider: "github",
	successStatus: 202,
	verify: verifyGithub,
	async handshake(req, auth, signal) {
		if (req.headers.get("X-GitHub-Event") !== "ping" || !(await verifyGithub(req, auth, signal))) {
			return null;
		}
		return new Response(null, { status: 202 });
	},
	identity(req) {
		return { deliveryId: githubDelivery(req) };
	},
	normalise(req) {
		const body = req.json();
		const family = requiredText(req.headers.get("X-GitHub-Event"), "X-GitHub-Event");
		if (family === "ping") return [];
		const repository = asObject(body.repository);
		const repo =
			stringField(repository.full_name) ?? stringField(asObject(body.organization).login);
		const action = stringField(body.action);
		const issue = asObject(body.issue ?? body.pull_request);
		const workflow = asObject(body.workflow_run ?? body.check_run ?? body.check_suite);
		const suite = asObject(workflow.check_suite ?? body.check_suite);
		const pullRef = Array.isArray(workflow.pull_requests)
			? asObject(workflow.pull_requests[0])
			: Array.isArray(suite.pull_requests)
				? asObject(suite.pull_requests[0])
				: {};
		const prNumber =
			typeof issue.number === "number"
				? issue.number
				: typeof body.number === "number"
					? body.number
					: typeof pullRef.number === "number"
						? pullRef.number
						: undefined;
		const number = prNumber ?? issue.number ?? body.number;
		const subject = asObject(body[family] ?? body.alert ?? body.security_advisory);
		const comment = asObject(body.comment ?? body.review);
		const review = asObject(body.review);
		const deployment = asObject(body.deployment);
		const advisory = asObject(
			body.security_advisory ?? body.repository_advisory ?? asObject(body.alert).security_advisory,
		);
		const status = asObject(body.deployment_status);
		const ref = stringField(body.ref);
		const branch =
			workflow.head_branch ??
			suite.head_branch ??
			(ref?.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref);
		const workflowName =
			asObject(body.workflow).name ?? workflow.name ?? asObject(workflow.app ?? suite.app).slug;
		const environment = status.environment ?? deployment.environment;
		const objectId = subject.ghsa_id ?? subject.number ?? subject.id;
		const labels = Array.isArray(issue.labels)
			? issue.labels
					.map((label) => stringField(asObject(label).name))
					.filter(Boolean)
					.join(",")
			: undefined;
		const title = stringField(
			issue.title ??
				(!githubCi.has(family) ? subject.name : undefined) ??
				advisory.summary ??
				subject.tag_name ??
				asObject(asObject(asObject(body.alert).dependency).package).name,
		);
		const commitCount =
			typeof body.size === "number"
				? body.size
				: Array.isArray(body.commits)
					? body.commits.length
					: 0;
		const fields = typedFields({
			family,
			action,
			repository: repo,
			number,
			objectId,
			workflow: workflowName,
			branch,
			ref,
			environment,
			labels,
			defaultBranch: repository.default_branch,
			conclusion: workflow.conclusion,
			state: status.state ?? subject.state,
			headSha: stringField(asObject(issue.head).sha ?? workflow.head_sha ?? body.sha),
			reviewId: comment.id ?? review.id,
			reviewState: stringField(review.state),
			production:
				deployment.production_environment === true ||
				String(environment).toLowerCase() === "production",
			pullRequest:
				family.startsWith("pull_request") ||
				family === "merge_queue" ||
				issue.pull_request !== undefined ||
				typeof pullRef.number === "number",
			commitCount: family === "push" ? commitCount : undefined,
			installationId: asObject(body.installation).id,
		});
		const derivedTitle =
			family === "push"
				? `Push to ${branch ?? ref} in ${repo}, ${commitCount} commits`
				: githubCi.has(family)
					? `${workflowName ?? family} ${workflow.conclusion ?? action ?? workflow.status ?? ""} on ${branch ?? repo}`
					: family === "deployment_status"
						? `Deployment to ${environment}: ${status.state}`
						: `${family} ${action ?? ""} in ${repo ?? "GitHub"}`;
		return [
			{
				type: action ? `${family}.${action}` : family,
				externalId: githubDelivery(req),
				typed: fields,
				titleSpecificity: title ? 1 : 0,
				title: title ?? derivedTitle,
				entity: number !== undefined && repo ? `${repo}#${number}` : repo,
				actor: stringField(asObject(body.sender).login),
				url: stringField(
					comment.html_url ??
						issue.html_url ??
						subject.html_url ??
						status.target_url ??
						body.compare,
				),
				occurredAt: timestampMs(
					comment.updated_at ??
						subject.updated_at ??
						issue.updated_at ??
						status.created_at ??
						asObject(body.head_commit).timestamp,
				),
			},
		];
	},
	fingerprint: githubFingerprint,
	severity(event) {
		const f = event.typed;
		if (f.family === "deployment_status" && (f.state === "failure" || f.state === "error")) {
			return f.production ? 5 : 4;
		}
		if (githubCi.has(String(f.family)) && githubFailures.has(String(f.conclusion))) {
			return f.branch !== undefined && f.branch === f.defaultBranch ? 4 : 3;
		}
		if (
			event.type === "issues.opened" ||
			event.type === "pull_request.opened" ||
			event.type === "pull_request.review_requested" ||
			(event.type === "issue_comment.created" && f.pullRequest) ||
			event.type === "pull_request_review_comment.created"
		) {
			return 2;
		}
		return 1;
	},
	urgency: urgencyFor,
	title(event) {
		return event.title ?? event.type;
	},
	resolves(event) {
		const f = event.typed;
		if (
			event.type === "issues.closed" ||
			event.type === "pull_request.closed" ||
			(githubCi.has(String(f.family)) && f.conclusion === "success") ||
			(f.family === "deployment_status" && f.state === "success") ||
			(["dependabot_alert", "security_advisory", "repository_advisory"].includes(
				String(f.family),
			) &&
				["dismissed", "fixed", "withdrawn"].includes(String(f.action)))
		) {
			return githubFingerprint(event);
		}
		return null;
	},
} satisfies SourceModule;

export function extractGithubPrWebhookHint(
	event: SourceEvent,
): { readonly repo: string; readonly number: number } | undefined {
	const f = event.typed;
	const repo = typeof f.repository === "string" ? f.repository : undefined;
	const num = typeof f.number === "number" ? f.number : undefined;
	if (!repo || num === undefined || !Number.isSafeInteger(num) || num <= 0) return undefined;
	const family = String(f.family ?? "");
	if (
		family.startsWith("pull_request") ||
		family === "merge_queue" ||
		f.pullRequest === true ||
		githubCi.has(family)
	) {
		return { repo, number: num };
	}
	return undefined;
}
