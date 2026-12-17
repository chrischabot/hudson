import { processExitCodes } from "@hudson/protocol/exit-codes";
import { EXTERNAL_HARNESS_KINDS, HARNESS_KINDS } from "@hudson/protocol/harness-models";
import { usageText } from "../usage.ts";
import { withOwnerCall } from "./audit.ts";
import {
	emitOutput,
	readFlagValue,
	type VerbContext,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

type OwnerCall = (
	method: string,
	params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

const USAGE = usageText("harness");

const VALUE_FLAGS = new Set(["--profile", "--code", "--text", "--reason"]);

const positional = (args: readonly string[]) =>
	args.filter((arg, i) => !arg.startsWith("-") && !VALUE_FLAGS.has(args[i - 1] ?? ""));

const isExternal = (value: string | undefined): value is (typeof EXTERNAL_HARNESS_KINDS)[number] =>
	(EXTERNAL_HARNESS_KINDS as readonly string[]).includes(value ?? "");

const isHarness = (value: string | undefined): value is (typeof HARNESS_KINDS)[number] =>
	(HARNESS_KINDS as readonly string[]).includes(value ?? "");

interface Availability {
	readonly harness: string;
	readonly status: string;
	readonly version: string | null;
	readonly auth: { readonly status: string; readonly detail?: string };
}

const line = (entry: Availability) =>
	`${entry.harness.padEnd(12)} ${entry.status.padEnd(20)} ${(entry.version ?? "-").padEnd(10)} auth ${entry.auth.status}${entry.auth.detail ? `  (${entry.auth.detail})` : ""}`;

const run = async (call: OwnerCall, { args, io, json }: VerbContext): Promise<number> => {
	const [sub = "list", a, b, c] = positional(args);
	const usage = () => {
		writeErrLine(io, USAGE);
		return processExitCodes.usage;
	};
	if (sub === "list" || sub === "status") {
		const result = (await call("harness.list", {})) as {
			readonly harnesses: readonly Availability[];
		};
		emitOutput(io, json, result, result.harnesses.map(line).join("\n"));
		return processExitCodes.clean;
	}
	if (sub === "probe") {
		if (!isExternal(a)) return usage();
		const result = (await call("harness.probe", { harness: a, force: true })) as {
			readonly availability: Availability;
		};
		emitOutput(io, json, result, line(result.availability));
		return processExitCodes.clean;
	}
	if (sub === "auth") {
		if (a === "start") {
			if (!isExternal(b)) return usage();
			const profileId = readFlagValue(args, "--profile");
			const result = await call("harness.auth.start", {
				harness: b,
				...(profileId ? { profileId } : {}),
			});
			const url = result.verificationUri ?? result.authorizeUrl;
			emitOutput(
				io,
				json,
				result,
				[
					`Attempt ${String(result.attemptId)} (${String(result.method)})`,
					...(url ? [`Open ${String(url)}`] : []),
					...(result.userCode ? [`Code ${String(result.userCode)}`] : []),
					...(result.detail ? [String(result.detail)] : []),
				].join("\n"),
			);
			return processExitCodes.clean;
		}
		if (a === "complete" && b) {
			const code = readFlagValue(args, "--code");
			const result = await call("harness.auth.complete", {
				attemptId: b,
				...(code ? { code } : {}),
			});
			emitOutput(
				io,
				json,
				result,
				`Sign-in ${String(result.status)}${result.detail ? `: ${String(result.detail)}` : ""}`,
			);
			return result.status === "completed" || result.status === "pending"
				? processExitCodes.clean
				: processExitCodes.failed;
		}
		if (a === "cancel" && b) {
			const result = await call("harness.auth.cancel", { attemptId: b });
			emitOutput(io, json, result, result.cancelled ? "Sign-in cancelled." : "No such sign-in.");
			return processExitCodes.clean;
		}
		return usage();
	}
	if (sub === "review") {
		if (!b || !c || (a !== "dispatch" && a !== "dismiss")) return usage();
		if (a === "dispatch") {
			const text = readFlagValue(args, "--text");
			const result = await call("harness.review.dispatch", {
				threadId: b,
				reviewId: c,
				...(text !== undefined ? { text } : {}),
				...(args.includes("--steer") ? { whenBusy: "steer" } : {}),
			});
			emitOutput(
				io,
				json,
				result,
				result.dispatched ? `Dispatched ${c}.` : `Review ${c} is no longer pending.`,
			);
			return result.dispatched ? processExitCodes.clean : processExitCodes.failed;
		}
		const reason = readFlagValue(args, "--reason");
		const result = await call("harness.review.dismiss", {
			threadId: b,
			reviewId: c,
			...(reason !== undefined ? { reason } : {}),
		});
		emitOutput(
			io,
			json,
			result,
			result.dismissed ? `Dismissed ${c}.` : `Review ${c} is no longer pending.`,
		);
		return result.dismissed ? processExitCodes.clean : processExitCodes.failed;
	}
	if (sub === "switch") {
		if (!a || !isHarness(b)) return usage();
		const profileId = readFlagValue(args, "--profile");
		const result = await call("thread.configure", {
			threadId: a,
			harness: b,
			...(profileId ? { profileId } : {}),
		});
		emitOutput(
			io,
			json,
			result,
			`Thread ${a} switches to ${b} at ${String(result.appliesAt ?? "next_load")}.`,
		);
		return processExitCodes.clean;
	}
	return usage();
};

export const harnessVerbs = {
	harness: withOwnerCall(run),
} satisfies VerbHandlers;
