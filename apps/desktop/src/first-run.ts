import { makePlatformError, type PlatformError } from "@hudson/platform/errors";
import * as Effect from "effect/Effect";
import type { DesktopHostBridge } from "./host-bridge.ts";
import type { DesktopFirstRun } from "./main.ts";

export type SignInPhase =
	| { readonly phase: "browser"; readonly authUrl: string }
	| { readonly phase: "signed-in"; readonly firstRun: DesktopFirstRun }
	| { readonly phase: "failed"; readonly message: string };

export const setUpAccount = (host: DesktopHostBridge) =>
	host.cliJson<DesktopFirstRun>(["init", "--no-login"], { timeoutMs: 180_000 });

export function signInThroughBrowser(
	host: DesktopHostBridge,
	options: {
		readonly openExternal: (url: string) => Promise<void>;
		readonly signal: AbortSignal;
		readonly onPhase: (phase: SignInPhase) => void;
	},
): Effect.Effect<DesktopFirstRun, PlatformError> {
	let opened = false;
	return host
		.cliJson(["inference", "login", "--no-browser"], {
			signal: options.signal,
			timeoutMs: 15 * 60_000,
			onStderrLine: (line) => {
				const authUrl = /(https:\/\/\S+)/u.exec(line)?.[1];
				if (authUrl === undefined || opened) return;
				opened = true;
				options.onPhase({ phase: "browser", authUrl });
				void options.openExternal(authUrl);
			},
		})
		.pipe(
			Effect.flatMap((login) =>
				(login as { readonly signedIn?: boolean }).signedIn === true
					? setUpAccount(host)
					: Effect.fail(
							makePlatformError("permission_denied", "This subscription cannot run Hudson.", {
								channel: "hudson:enrollment:create-local",
							}),
						),
			),
			Effect.tap((firstRun) =>
				Effect.sync(() => options.onPhase({ phase: "signed-in", firstRun })),
			),
			Effect.tapError((error) =>
				Effect.sync(() => options.onPhase({ phase: "failed", message: error.message })),
			),
		);
}
