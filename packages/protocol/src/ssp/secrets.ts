import * as Schema from "effect/Schema";
import { NonNegInt } from "../fields.ts";
import { HostIdString, SecretHandleIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { OptionalCardHint } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const SecretProviders = Schema.Array(
	stored({
		provider: Schema.String,
		state: Schema.String,
		desktopEnabled: Schema.Boolean,
		desktopAccount: Schema.optionalKey(Schema.String),
		serviceAccountConfigured: Schema.Boolean,
		allowedVaults: Schema.Array(Schema.String),
		lastRefreshedAt: Schema.optionalKey(NonNegInt),
		detail: Schema.optionalKey(Schema.String),
		retryAfterMs: Schema.optionalKey(NonNegInt),
	}),
);

export const secretsContracts = {
	"secrets.list": {
		mutation: false,
		replay: "safe",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			query: Schema.optionalKey(Schema.String),
			category: Schema.optionalKey(
				Schema.Literals([
					"login",
					"credit_card",
					"identity",
					"api_credential",
					"password",
					"secure_note",
					"other",
				]),
			),
			origin: Schema.optionalKey(Schema.String),
			vault: Schema.optionalKey(Schema.String),
		}),
		result: stored({
			items: Schema.Array(
				stored({
					handle: SecretHandleIdString,
					provider: Schema.String,
					vaultId: Schema.String,
					vaultName: Schema.String,
					itemId: Schema.String,
					title: Schema.String,
					category: Schema.String,
					origins: Schema.Array(Schema.String),
					usernameHint: Schema.optionalKey(Schema.String),
					cardHint: OptionalCardHint,
					hasTotp: Schema.Boolean,
					fieldLabels: Schema.Array(Schema.String),
					tags: Schema.Array(Schema.String),
				}),
			),
		}),
	},
	"secrets.providers.status": {
		mutation: false,
		replay: "safe",
		params: args({ hostId: Schema.optionalKey(HostIdString) }),
		result: stored({
			providers: SecretProviders,
			onePasswordMcp: stored({
				detected: Schema.Boolean,
				path: Schema.optionalKey(Schema.String),
				enabled: Schema.optionalKey(Schema.Boolean),
			}),
			rateLimitHeadroom: Schema.optionalKey(
				stored({
					remaining: NonNegInt,
					limit: Schema.optionalKey(NonNegInt),
					resetAt: Schema.optionalKey(NonNegInt),
				}),
			),
		}),
	},
	"secrets.1password.configure": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			desktopEnabled: Schema.optionalKey(Schema.Boolean),
			desktopAccount: Schema.optionalKey(Schema.String),
			serviceAccountToken: Schema.optionalKey(Schema.String),
			clearServiceAccountToken: Schema.optionalKey(Schema.Boolean),
			allowedVaults: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
		result: stored({ configured: Schema.Boolean, providers: SecretProviders }),
	},
	"secrets.1password.refresh": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			force: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({ refreshedAt: NonNegInt, itemCount: NonNegInt, providers: SecretProviders }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
