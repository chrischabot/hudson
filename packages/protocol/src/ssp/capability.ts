import * as Schema from "effect/Schema";
import { BpMcpPromptsListResult } from "../bp.ts";
import { Base64Url64, NonEmptyText, NonNegInt, ValidUrl } from "../fields.ts";
import { ThreadIdString } from "../ids.ts";
import { CodexProfileTransport, McpWebSearch } from "../mcp.ts";
import { args, stored } from "../schema.ts";
import {
	AppCallRequest,
	CommerceToolKinds,
	IntAboveZero,
	McpPromptMessages,
	OptionalLimit100,
	ThreadParams,
} from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const CapabilityItem = stored({
	name: Schema.String,
	scope: Schema.String,
	scopeRef: Schema.optionalKey(Schema.String),
	type: Schema.String,
	recordId: Schema.NullOr(Schema.String),
	enabled: Schema.Boolean,
	availableHere: Schema.Boolean,
	unavailableReason: Schema.optionalKey(Schema.String),
	skill: Schema.optionalKey(
		stored({
			rev: Schema.String,
			diagnostics: Schema.optionalKey(Schema.Array(Schema.String)),
			origin: Schema.String,
			source: Schema.String,
			installedAt: Schema.optionalKey(NonNegInt),
			installedBy: Schema.optionalKey(
				stored({
					device: Schema.optionalKey(Schema.String),
					threadId: Schema.optionalKey(Schema.String),
					reason: Schema.optionalKey(Schema.String),
				}),
			),
			update: Schema.optionalKey(stored({ rev: Schema.String })),
		}),
	),
	operation: Schema.optionalKey(
		stored({
			version: NonNegInt,
			digest: Schema.String,
			site: Schema.String,
			bindings: Schema.Array(Schema.String),
		}),
	),
	server: Schema.optionalKey(
		stored({
			entry: stored({
				webSearch: Schema.optionalKey(McpWebSearch),
				webhookManagement: Schema.optionalKey(
					stored({
						provider: Schema.String,
						tool: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
					}),
				),
				vendor: Schema.optionalKey(
					stored({
						provider: Schema.Literals(["stripe", "shopify", "generic"]),
						merchant: Schema.String.pipe(
							Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
						),
						canMoveMoney: Schema.optionalKey(Schema.Boolean),
						tools: CommerceToolKinds,
					}),
				),
				hosts: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
				enabled: Schema.optionalKey(Schema.Boolean),
				required: Schema.optionalKey(Schema.Boolean),
				elicitation: Schema.optionalKey(Schema.Boolean),
				roots: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
				sandbox: Schema.optionalKey(Schema.String),
				transport: stored({
					server: Schema.optionalKey(Schema.String),
					type: Schema.String,
					url: Schema.optionalKey(Schema.String),
					command: Schema.optionalKey(Schema.String),
					headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					args: Schema.optionalKey(Schema.Array(Schema.String)),
					env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					cwd: Schema.optionalKey(Schema.String),
				}),
				auth: Schema.optionalKey(
					stored({
						scopes: Schema.optionalKey(Schema.Array(Schema.String)),
						clientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
						credential: Schema.optionalKey(Schema.String),
						mode: Schema.String,
					}),
				),
				share: Schema.optionalKey(Schema.String),
				startup: Schema.optionalKey(Schema.String),
				timeouts: Schema.optionalKey(
					stored({
						startupMs: Schema.optionalKey(NonNegInt),
						callMs: Schema.optionalKey(NonNegInt),
						maxCallMs: Schema.optionalKey(NonNegInt),
					}),
				),
				tools: Schema.optionalKey(
					stored({
						allow: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
						deny: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
						approval: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					}),
				),
				sampling: Schema.optionalKey(stored({ allowed: Schema.Boolean })),
				trust: Schema.optionalKey(Schema.String),
				exposure: Schema.optionalKey(Schema.String),
			}),
			lastHandshakeAt: Schema.optionalKey(Schema.NullOr(NonNegInt)),
			state: Schema.String,
			stateReason: Schema.optionalKey(Schema.String),
			toolCount: NonNegInt,
			auth: stored({
				mode: Schema.String,
				state: Schema.String,
				subject: Schema.optionalKey(Schema.String),
				scopes: Schema.optionalKey(Schema.Array(Schema.String)),
				group: Schema.optionalKey(Schema.String),
			}),
		}),
	),
	oauthGroup: Schema.optionalKey(
		stored({
			issuer: Schema.String,
			clientId: Schema.String,
			secretHandle: Schema.String,
			members: Schema.Array(
				stored({
					server: Schema.String,
					url: Schema.String,
					scopes: Schema.Array(Schema.String),
					headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
				}),
			),
			state: Schema.String,
			subject: Schema.optionalKey(Schema.String),
		}),
	),
});

const CapabilityEntryPatch = args({
	webSearch: Schema.optionalKey(McpWebSearch),
	webhookManagement: Schema.optionalKey(
		args({
			provider: Schema.Literals(["stripe", "linear", "github"]),
			tool: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
		}),
	),
	vendor: Schema.optionalKey(
		args({
			provider: Schema.Literals(["stripe", "shopify", "generic"]),
			merchant: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
			canMoveMoney: Schema.optionalKey(Schema.Boolean),
			tools: CommerceToolKinds,
		}),
	),
	hosts: Schema.optionalKey(
		Schema.Union([Schema.Literals(["any", "local-only"]), Schema.Array(Schema.String)]),
	),
	enabled: Schema.optionalKey(Schema.Boolean),
	required: Schema.optionalKey(Schema.Boolean),
	elicitation: Schema.optionalKey(Schema.Boolean),
	roots: Schema.optionalKey(Schema.String),
	sandbox: Schema.optionalKey(Schema.String),
	transport: Schema.Union([
		CodexProfileTransport,
		args({
			type: Schema.Literal("http"),
			url: Schema.String,
			headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		}),
		args({
			type: Schema.Literal("stdio"),
			command: Schema.String,
			args: Schema.optionalKey(Schema.Array(Schema.String)),
			env: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
			cwd: Schema.optionalKey(Schema.String),
		}),
	]),
	auth: Schema.optionalKey(
		args({
			scopes: Schema.optionalKey(Schema.Array(Schema.String)),
			clientId: Schema.optionalKey(Schema.NullOr(Schema.String)),
			credential: Schema.optionalKey(Schema.String),
			mode: Schema.Literals(["oauth", "client_credentials", "ema", "bearer", "none"]),
		}),
	),
	share: Schema.optionalKey(Schema.Literals(["host", "thread"])),
	startup: Schema.optionalKey(Schema.Literals(["connection", "catalog"])),
	timeouts: Schema.optionalKey(
		args({
			startupMs: Schema.optionalKey(NonNegInt),
			callMs: Schema.optionalKey(NonNegInt),
			maxCallMs: Schema.optionalKey(NonNegInt),
		}),
	),
	tools: Schema.optionalKey(
		args({
			allow: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
			deny: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))),
			approval: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		}),
	),
	sampling: Schema.optionalKey(args({ allowed: Schema.Boolean })),
	trust: Schema.optionalKey(Schema.Literals(["user-declared", "verified-publisher", "untrusted"])),
	exposure: Schema.optionalKey(Schema.Literals(["deferred", "always", "hidden"])),
});

export const capabilityContracts = {
	"capability.list": {
		mutation: false,
		replay: "safe",
		params: args({
			type: Schema.optionalKey(
				Schema.Literals(["skill", "mcp_server", "website_operation", "oauth_grant_group"]),
			),
			scope: Schema.optionalKey(
				Schema.Literals(["bundled", "owner", "project", "role", "thread", "workspace", "mcp"]),
			),
			scopeRef: Schema.optionalKey(Schema.String),
		}),
		result: stored({ configRevision: Schema.String, items: Schema.Array(CapabilityItem) }),
	},
	"capability.tools": {
		mutation: false,
		replay: "safe",
		params: args({ server: Schema.String }),
		result: stored({
			tools: Schema.Array(
				stored({
					name: Schema.String,
					title: Schema.optionalKey(Schema.String),
					summary: Schema.String,
					visibility: Schema.Array(Schema.String),
					policy: Schema.String,
					readOnly: Schema.Boolean,
				}),
			),
		}),
	},
	"capability.server.probe": {
		mutation: false,
		replay: "safe",
		params: args({ entry: CapabilityEntryPatch }),
		result: Schema.Union([
			stored({
				ok: Schema.Literal(true),
				era: Schema.String,
				toolCount: NonNegInt,
				skillCount: Schema.optionalKey(NonNegInt),
				instructions: Schema.optionalKey(Schema.String),
			}),
			stored({ ok: Schema.Literal(false), stage: Schema.String, error: Schema.String }),
		]),
	},
	"capability.server.undo": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			source: Schema.String,
			scope: Schema.Literals(["owner", "project", "role", "thread"]),
			scopeRef: Schema.optionalKey(Schema.String),
			gesture: Base64Url64,
		}),
		result: stored({ recordId: Schema.String }),
	},
	"capability.server.save": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: NonEmptyText,
			scope: Schema.optionalKey(Schema.Literals(["owner", "project", "role"])),
			scopeRef: Schema.optionalKey(Schema.String),
			entry: CapabilityEntryPatch,
			gesture: Base64Url64,
		}),
		result: stored({ recordId: Schema.String }),
	},
	"capability.item.mutate": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			type: Schema.Literals(["skill", "mcp_server", "website_operation"]),
			name: NonEmptyText,
			scope: Schema.Literals(["owner", "project", "role"]),
			scopeRef: Schema.optionalKey(Schema.String),
			action: Schema.Literals(["enable", "disable", "remove"]),
			gesture: Base64Url64,
		}),
		result: stored({ recordId: Schema.String }),
	},
	"capability.server.restart": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ server: Schema.String }),
		result: stored({ state: Schema.String }),
	},
	"capability.oauthGroup.save": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			group: args({
				issuer: ValidUrl,
				clientId: NonEmptyText,
				secretHandle: Schema.String.pipe(
					Schema.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_.-]*$/u)),
				),
				members: Schema.Array(
					args({
						server: Schema.String.pipe(
							Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
						),
						url: ValidUrl,
						scopes: Schema.Array(NonEmptyText).pipe(Schema.check(Schema.isMaxLength(64))),
						headers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
					}),
				).pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(32))),
			}),
			gesture: Base64Url64,
		}),
		result: stored({ recordId: Schema.String, memberRecordIds: Schema.Array(Schema.String) }),
	},
	"capability.oauthGroup.remove": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			removeMembers: Schema.optionalKey(Schema.Boolean),
			gesture: Base64Url64,
		}),
		result: stored({
			recordId: Schema.String,
			removedMemberRecordIds: Schema.Array(Schema.String),
		}),
	},
	"capability.oauthGroup.auth.begin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			group: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
			scopes: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
		result: stored({
			flowId: Schema.String,
			authoriseUrl: Schema.String,
			redirect: Schema.String,
			expiresAt: NonNegInt,
		}),
	},
	"capability.oauthGroup.auth.signOut": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			group: Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(128))),
		}),
		result: stored({ revoked: Schema.String }),
	},
	"capability.auth.begin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			server: Schema.String,
			scopes: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
		result: stored({
			flowId: Schema.String,
			authoriseUrl: Schema.String,
			redirect: Schema.String,
			expiresAt: NonNegInt,
		}),
	},
	"capability.auth.status": {
		mutation: false,
		replay: "safe",
		params: args({ flowId: Schema.String }),
		result: stored({ state: Schema.String, error: Schema.optionalKey(Schema.String) }),
	},
	"capability.auth.cancel": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ flowId: Schema.String }),
		result: stored({}),
	},
	"capability.auth.signOut": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ server: Schema.String }),
		result: stored({ revoked: Schema.String }),
	},
	"capability.secret.list": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			secrets: Schema.Array(
				stored({
					name: Schema.String,
					setAt: NonNegInt,
					usedBy: Schema.Array(Schema.String),
					origin: Schema.optionalKey(Schema.String),
				}),
			),
		}),
	},
	"capability.secret.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			name: Schema.String,
			value: Schema.String,
			origin: Schema.optionalKey(Schema.String),
			username: Schema.optionalKey(Schema.String),
		}),
		result: stored({ handle: Schema.String }),
	},
	"capability.secret.delete": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ name: Schema.String }),
		result: stored({}),
	},
	"capability.skill.install": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			gesture: Schema.optionalKey(Base64Url64),
			source: Schema.String,
			scope: Schema.optionalKey(
				Schema.Literals(["bundled", "owner", "project", "role", "thread", "workspace", "mcp"]),
			),
			scopeRef: Schema.optionalKey(Schema.String),
		}),
		result: stored({ item: CapabilityItem }),
	},
	"capability.skill.find": {
		mutation: false,
		replay: "safe",
		params: args({ query: Schema.String, limit: Schema.optionalKey(IntAboveZero) }),
		result: stored({
			results: Schema.Array(
				stored({
					name: Schema.String,
					source: Schema.String,
					description: Schema.String,
					installs: Schema.optionalKey(NonNegInt),
					installed: Schema.Boolean,
				}),
			),
		}),
	},
	"capability.history": {
		mutation: false,
		replay: "safe",
		params: args({
			type: Schema.optionalKey(
				Schema.Literals(["skill", "mcp_server", "website_operation", "oauth_grant_group"]),
			),
			limit: OptionalLimit100,
			cursor: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			changes: Schema.Array(
				stored({
					name: Schema.String,
					scope: Schema.String,
					scopeRef: Schema.optionalKey(Schema.String),
					recordId: Schema.String,
					at: NonNegInt,
					type: Schema.String,
					action: Schema.String,
					author: stored({
						kind: Schema.String,
						principalId: Schema.String,
						threadId: Schema.optionalKey(Schema.String),
						reason: Schema.optionalKey(Schema.String),
					}),
					diff: Schema.optionalKey(Schema.String),
					undo: Schema.optionalKey(
						stored({ recordId: Schema.String, source: Schema.optionalKey(Schema.String) }),
					),
				}),
			),
			nextCursor: Schema.optionalKey(Schema.String),
		}),
	},
	"speech.transcribe": {
		mutation: false,
		replay: "safe",
		params: args({
			language: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(16))),
			),
			mimeType: Schema.optionalKey(
				Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
			),
		}),
		result: Schema.Union([
			stored({ unavailable: Schema.Literal(true), reason: Schema.optionalKey(Schema.String) }),
			stored({
				text: Schema.String,
				language: Schema.optionalKey(Schema.String),
				segments: Schema.optionalKey(
					Schema.Array(stored({ startMs: NonNegInt, endMs: NonNegInt, text: Schema.String })),
				),
			}),
		]),
	},
	"mcp.prompts.list": {
		mutation: false,
		replay: "safe",
		params: ThreadParams,
		result: BpMcpPromptsListResult,
	},
	"mcp.prompts.get": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			server: Schema.String,
			name: Schema.String,
			arguments: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
		}),
		result: McpPromptMessages,
	},
	"mcp.complete": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			server: Schema.String,
			ref: Schema.Json,
			argument: stored({ name: Schema.String, value: Schema.String }),
		}),
		result: stored({ values: Schema.Array(Schema.String), hasMore: Schema.Boolean }),
	},
	"apps.request": {
		mutation: true,
		replay: "idempotent_receipt",
		params: AppCallRequest,
		result: stored({ result: Schema.Json }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
