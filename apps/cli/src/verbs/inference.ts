import { processExitCodes } from "@hudson/protocol/exit-codes";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, ownerCall } from "./audit.ts";
import {
	emitOutput,
	hasFlag,
	readFlagValue,
	type VerbContext,
	type VerbHandlers,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

const USAGE = usageText("inference");
const TERMINAL = new Set(["completed", "failed", "cancelled", "expired", "interrupted"]);

interface ProfileView {
	readonly profileId: string;
	readonly label: string;
	readonly email?: string;
	readonly connection: string;
	readonly admission: string;
	readonly planUsage: string;
	readonly limit: { readonly state: string };
}

const signedIn = (profile: ProfileView) =>
	profile.connection === "connected" &&
	profile.planUsage === "enabled" &&
	(profile.admission === "ok" || profile.admission === "unchecked");

const describeProfile = (profile: ProfileView) => {
	const name = profile.email ?? profile.label;
	if (profile.connection !== "connected")
		return `${name}: signed out. Sign in again with hudson inference login.`;
	if (profile.admission === "denied" || profile.admission === "revoked")
		return `${name}: signed in, but this subscription cannot run Hudson.`;
	if (profile.planUsage !== "enabled")
		return `${name}: signed in, but Hudson may not use this plan yet. Allow it in the room's settings.`;
	if (profile.limit.state === "limited")
		return `${name}: signed in, but its usage limit is reached; Hudson waits for it to reset.`;
	return `${name}: signed in and ready.`;
};

const listProfiles = async (context: VerbContext, attemptId?: string) =>
	(await ownerCall(context.layout, "inference.profiles.list", attemptId ? { attemptId } : {})) as {
		profiles: ProfileView[];
		attempt?: { phase: string; profileId?: string; expiresAt?: number };
	};

export const openBrowser = (url: string) => {
	if (
		process.platform !== "darwin" &&
		process.platform !== "win32" &&
		!process.env.DISPLAY &&
		!process.env.WAYLAND_DISPLAY
	)
		return false;
	const command =
		process.platform === "darwin"
			? ["open", url]
			: process.platform === "win32"
				? ["cmd", "/c", "start", "", url]
				: ["xdg-open", url];
	try {
		Bun.spawn(command, { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
		return true;
	} catch {
		return false;
	}
};

async function status(context: VerbContext) {
	const { profiles } = await listProfiles(context);
	const active = profiles.filter(signedIn);
	emitOutput(
		context.io,
		context.json,
		{ signedIn: active.length > 0, profiles },
		profiles.length === 0
			? "No inference subscription is signed in. Run hudson inference login."
			: profiles.map(describeProfile).join("\n"),
	);
	return processExitCodes.clean;
}

async function login(context: VerbContext) {
	const { args, io } = context;
	const label = readFlagValue(args, "--label");
	const started = (await ownerCall(context.layout, "inference.signin.start", {
		mode: "first",
		listen: "host",
		...(label ? { label } : {}),
	})) as { attemptId: string; authUrl: string; expiresAt: number };
	writeOutLine(
		context.json ? { ...io, stdout: io.stderr } : io,
		`Sign in to your ChatGPT subscription in the browser: ${started.authUrl}`,
	);
	if (!hasFlag(args, "--no-browser")) openBrowser(started.authUrl);
	for (;;) {
		if (context.signal.aborted) {
			await ownerCall(context.layout, "inference.signin.cancel", { attemptId: started.attemptId });
			return processExitCodes.failed;
		}
		const { attempt } = await listProfiles(context, started.attemptId);
		if (attempt && TERMINAL.has(attempt.phase)) {
			if (attempt.phase !== "completed" || !attempt.profileId) {
				writeErrLine(io, `Sign-in did not complete (${attempt.phase}).`);
				return processExitCodes.failed;
			}
			await ownerCall(context.layout, "inference.limit.probe", { profileId: attempt.profileId });
			const { profiles } = await listProfiles(context);
			const profile = profiles.find((p) => p.profileId === attempt.profileId);
			const ok = profile !== undefined && signedIn(profile);
			emitOutput(
				io,
				context.json,
				{ signedIn: ok, profileId: attempt.profileId, admission: profile?.admission ?? null },
				ok
					? `Signed in as ${profile.email ?? profile.label} (${attempt.profileId}).`
					: `Signed in, but this subscription cannot run Hudson (${profile?.admission ?? "unknown"}).`,
			);
			return ok ? processExitCodes.clean : processExitCodes.failed;
		}
		await Bun.sleep(1_000);
	}
}

async function logout(context: VerbContext) {
	const { args, io } = context;
	const requested = readFlagValue(args, "--profile");
	const { profiles } = await listProfiles(context);
	const candidates = requested
		? profiles.filter((p) => p.profileId === requested)
		: profiles.filter((p) => p.connection === "connected");
	if (candidates.length !== 1) {
		writeErrLine(
			io,
			candidates.length === 0
				? "No signed-in inference profile matches."
				: "Several profiles are signed in; choose one with --profile <id>.",
		);
		return processExitCodes.usage;
	}
	const profileId = candidates[0]?.profileId;
	const result = (await ownerCall(
		context.layout,
		"inference.signout",
		{ profileId, scope: hasFlag(args, "--account") ? "account" : "host" },
		120_000,
	)) as { revocation: string; pendingHosts?: string[] };
	emitOutput(
		io,
		context.json,
		{ profileId, ...result },
		`Signed out${result.pendingHosts?.length ? `; ${result.pendingHosts.length} other hosts sign out when they next connect` : ""}.`,
	);
	return processExitCodes.clean;
}

export const inferenceVerbs = {
	inference: async (context) => {
		const sub = context.args.find((a) => !a.startsWith("-")) ?? "status";
		const run =
			sub === "status" ? status : sub === "login" ? login : sub === "logout" ? logout : undefined;
		if (!run) {
			writeErrLine(context.io, USAGE);
			return processExitCodes.usage;
		}
		try {
			return await run(context);
		} catch (error) {
			writeErrLine(context.io, error instanceof Error ? error.message : String(error));
			return error instanceof DaemonUnavailable
				? processExitCodes.serviceUnavailable
				: processExitCodes.failed;
		}
	},
} satisfies VerbHandlers;
