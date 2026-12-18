import { makePlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import { makeDeviceMembership } from "./device-membership.ts";
import type { DesktopNativeContext, NativeHandlers } from "./native.ts";
import { makeAccountHandlers, type PasskeyWindowPort } from "./native-account.ts";
import { makeFileHandlers } from "./native-files.ts";
import { makeDeviceKeyCustody, makeKeyHandlers } from "./native-keys.ts";
import { makeNotifyHandlers } from "./native-notify.ts";
import { makeShellHandlers } from "./native-shell.ts";
import { makeSshHandlers } from "./native-ssh.ts";
import { type DesktopUpdaterOptions, makeUpdateHandlers } from "./native-updates.ts";
import { makeWhiteboard } from "./whiteboard/native.ts";

export function createNativeDesktopHandlers(
	ctx: DesktopNativeContext,
	options: {
		readonly windowHandlers: NativeHandlers;
		readonly openRoute: (route: string) => Effect.Effect<void>;
		readonly passkeyWindows: PasskeyWindowPort;
		readonly updates: DesktopUpdaterOptions | undefined;
	},
) {
	const custody = makeDeviceKeyCustody(ctx);
	const account = makeAccountHandlers(ctx, custody, options.passkeyWindows);
	const shell = makeShellHandlers(ctx);
	const whiteboard = makeWhiteboard(ctx);
	const { pair, ...accountHandlers } = account;
	const updates =
		options.updates !== undefined ? makeUpdateHandlers(ctx, options.updates) : undefined;
	const { check: _check, ...updateHandlers } = updates ?? { check: undefined };
	const unconfigured = Effect.fail(
		makePlatformError("unavailable", "This build was packaged without an update service.", {
			channel: "hudson:updates:check",
		}),
	);
	const handlers: NativeHandlers = {
		...makeKeyHandlers(custody),
		...accountHandlers,
		...makeFileHandlers(ctx),
		...makeNotifyHandlers({ ...ctx, openRoute: options.openRoute }),
		...shell.handlers,
		...whiteboard.handlers,
		...makeSshHandlers(ctx),
		...options.windowHandlers,
		...(updates !== undefined
			? updateHandlers
			: {
					"hudson:updates:state": () => Effect.succeed({ state: "unconfigured" }),
					"hudson:updates:check": () => unconfigured,
					"hudson:updates:install": () => unconfigured,
					"hudson:updates:channel": () => unconfigured,
				}),
	};
	return {
		handlers,
		pair,
		deliverDeepLink: shell.deliverDeepLink,
		closeWhiteboard: whiteboard.close,
		displayCall: whiteboard.displayCall,
		membership: makeDeviceMembership(ctx.userData, custody),
	};
}
