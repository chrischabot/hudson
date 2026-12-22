import * as Schema from "effect/Schema";
import { HttpsUrl, NonNegInt } from "../fields.ts";
import { HostIdString, SecretHandleIdString, ThreadIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { DirectoryProfile } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

export const commerceContracts = {
	"commerce.handoff.get": {
		mutation: false,
		replay: "safe",
		params: args({
			threadId: ThreadIdString,
			handoffId: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_:-]{1,256}$/u))),
		}),
		result: stored({
			continueUrl: HttpsUrl.pipe(
				Schema.check(
					Schema.isMaxLength(8192),
					Schema.makeFilter((value) => {
						const url = URL.parse(value);
						return url !== null && !url.username && !url.password;
					}),
				),
			),
		}),
	},
	"commerce.identity.get": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: DirectoryProfile,
	},
	"commerce.identity.sign": {
		mutation: false,
		replay: "safe",
		params: args({}),
		result: stored({
			signature: Schema.String.pipe(Schema.check(Schema.isPattern(/^[A-Za-z0-9_-]{86}$/u))),
		}),
	},
	"payments.status": {
		mutation: false,
		replay: "safe",
		params: args({ hostId: Schema.optionalKey(HostIdString) }),
		result: stored({
			rails: Schema.Array(
				stored({
					rail: Schema.String,
					state: Schema.String,
					detail: Schema.optionalKey(Schema.String),
					cards: Schema.optionalKey(NonNegInt),
				}),
			),
			stripeLink: stored({
				state: Schema.String,
				country: Schema.optionalKey(Schema.String),
				remainingMinor: Schema.optionalKey(NonNegInt),
				detail: Schema.optionalKey(Schema.String),
			}),
			cards: Schema.Array(
				stored({
					handle: SecretHandleIdString,
					title: Schema.String,
					provider: Schema.String,
					vaultName: Schema.String,
					brand: Schema.optionalKey(Schema.String),
					last4: Schema.optionalKey(Schema.String),
					exp: Schema.optionalKey(Schema.String),
				}),
			),
			railOrder: Schema.Array(Schema.String),
			customOrder: Schema.Boolean,
		}),
	},
	"payments.preferences.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			railOrder: Schema.NullOr(
				Schema.Array(
					Schema.Literals([
						"web_stripe_link_vcard",
						"owner_chrome_saved",
						"1password_card",
						"vault_card",
					]),
				).pipe(
					Schema.check(
						Schema.isMinLength(4),
						Schema.isMaxLength(4),
						Schema.makeFilter((order) => new Set(order).size === order.length),
					),
				),
			),
		}),
		result: stored({ railOrder: Schema.Array(Schema.String), customOrder: Schema.Boolean }),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
