import * as Schema from "effect/Schema";
import { HttpUrl, NonEmptyText, NonNegInt } from "../fields.ts";
import { HostIdString } from "../ids.ts";
import { args, stored } from "../schema.ts";
import { IntAboveZero } from "../shapes.ts";
import type { SspMethodContract } from "./primitives.ts";

const OptionalKeyModifiers = Schema.optionalKey(
	args({
		alt: Schema.optionalKey(Schema.Boolean),
		ctrl: Schema.optionalKey(Schema.Boolean),
		control: Schema.optionalKey(Schema.Boolean),
		meta: Schema.optionalKey(Schema.Boolean),
		shift: Schema.optionalKey(Schema.Boolean),
	}),
);

export const browserContracts = {
	"browser.pair.begin": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			open: Schema.optionalKey(Schema.Boolean),
		}),
		result: stored({
			opened: Schema.optionalKey(Schema.Boolean),
			code: Schema.String,
			display: Schema.String,
			expiresAt: NonNegInt,
			ttlMs: NonNegInt,
			port: Schema.optionalKey(NonNegInt),
			setupUrl: Schema.optionalKey(Schema.String),
			storeUrl: Schema.optionalKey(Schema.String),
			extensionIds: Schema.Array(Schema.String),
		}),
	},
	"browser.pair.list": {
		mutation: false,
		replay: "safe",
		params: args({ hostId: Schema.optionalKey(HostIdString) }),
		result: stored({
			relay: Schema.String,
			pairings: Schema.Array(
				stored({
					key: Schema.String,
					pairedAt: NonNegInt,
					lastSeen: Schema.optionalKey(NonNegInt),
					id: Schema.optionalKey(Schema.String),
					name: Schema.optionalKey(Schema.String),
					connected: Schema.Boolean,
					tabs: NonNegInt,
				}),
			),
			pendingCodes: NonNegInt,
			extensionPort: Schema.optionalKey(NonNegInt),
			headless: Schema.String,
			chromium: Schema.optionalKey(Schema.String),
			extensionSettings: Schema.optionalKey(
				stored({
					humanInput: Schema.Boolean,
					idleCloseMinutes: Schema.Union([Schema.Literals([10, 30, 60]), Schema.Null]),
				}),
			),
			preferredOwnerHost: Schema.NullOr(Schema.String),
			detail: Schema.optionalKey(Schema.String),
		}),
	},
	"browser.pair.revoke": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({ hostId: Schema.optionalKey(HostIdString), key: NonEmptyText }),
		result: stored({ revoked: Schema.Boolean, dropped: Schema.Boolean }),
	},
	"browser.hosts.list": {
		mutation: false,
		replay: "safe",
		params: args({ hostId: Schema.optionalKey(HostIdString) }),
		result: stored({
			hosts: Schema.Array(
				stored({
					hostId: HostIdString,
					name: Schema.String,
					kind: Schema.String,
					connected: Schema.Boolean,
					ownerChromeConnected: Schema.Boolean,
					browsers: Schema.optionalKey(
						Schema.Array(
							stored({
								id: Schema.String,
								name: Schema.String,
								connected: Schema.Boolean,
								tabs: NonNegInt,
							}),
						),
					),
					headless: Schema.String,
					preferred: Schema.Boolean,
				}),
			),
			preferredOwnerHost: Schema.NullOr(Schema.String),
		}),
	},
	"browser.preferences.set": {
		mutation: true,
		replay: "idempotent_receipt",
		params: args({
			hostId: Schema.optionalKey(HostIdString),
			preferredOwnerHost: Schema.optionalKey(
				Schema.NullOr(
					Schema.String.pipe(Schema.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
				),
			),
			humanInput: Schema.optionalKey(Schema.Boolean),
			idleCloseMinutes: Schema.optionalKey(
				Schema.Union([Schema.Literals([10, 30, 60]), Schema.Null]),
			),
		}),
		result: stored({
			preferredOwnerHost: Schema.NullOr(Schema.String),
			extensionSettings: Schema.optionalKey(
				stored({
					humanInput: Schema.Boolean,
					idleCloseMinutes: Schema.Union([Schema.Literals([10, 30, 60]), Schema.Null]),
				}),
			),
		}),
	},
	"browser.input": {
		mutation: true,
		replay: "unsafe_no_retry",
		params: args({
			tabId: Schema.Union([
				Schema.String.pipe(
					Schema.check(
						Schema.isMinLength(1),
						Schema.isMaxLength(128),
						Schema.makeFilter(
							(value) => value !== "." && value !== ".." && /^[\w.-]+$/u.test(value),
						),
					),
				),
				NonNegInt,
			]),
			hostId: Schema.optionalKey(HostIdString),
			event: Schema.Union([
				args({ type: Schema.Literal("takeover") }),
				args({ type: Schema.Literal("handback") }),
				args({
					type: Schema.Literal("mouse"),
					action: Schema.Literals(["move", "down", "up"]),
					x: Schema.Finite,
					y: Schema.Finite,
					button: Schema.optionalKey(Schema.Literals(["left", "right", "middle"])),
					clickCount: Schema.optionalKey(IntAboveZero),
					modifiers: OptionalKeyModifiers,
				}),
				args({
					type: Schema.Literal("wheel"),
					x: Schema.Finite,
					y: Schema.Finite,
					deltaX: Schema.optionalKey(Schema.Finite),
					deltaY: Schema.optionalKey(Schema.Finite),
					modifiers: OptionalKeyModifiers,
				}),
				args({
					type: Schema.Literal("key"),
					action: Schema.optionalKey(Schema.Literals(["press", "down", "up"])),
					down: Schema.optionalKey(Schema.Boolean),
					key: NonEmptyText,
					code: Schema.optionalKey(Schema.String),
					text: Schema.optionalKey(Schema.String),
					modifiers: OptionalKeyModifiers,
					mac: Schema.optionalKey(Schema.Boolean),
				}),
				args({ type: Schema.Literal("text"), text: NonEmptyText }),
				args({
					type: Schema.Literal("navigate"),
					action: Schema.optionalKey(Schema.Literals(["goto", "back", "forward", "reload"])),
					url: Schema.optionalKey(HttpUrl),
				}),
			]).pipe(
				Schema.check(
					Schema.makeFilter(
						(event) =>
							event.type !== "navigate" ||
							(event.action !== undefined && event.action !== "goto") ||
							(typeof event.url === "string" && event.url.length > 0),
					),
				),
			),
		}),
		result: stored({
			accepted: Schema.Boolean,
			controlState: Schema.optionalKey(Schema.Literals(["agent", "handoff", "owner"])),
		}),
	},
} satisfies Readonly<Record<string, SspMethodContract>>;
