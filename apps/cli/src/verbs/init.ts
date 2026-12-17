import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import { PrivatePathError } from "@hudson/store/errors";
import * as Schema from "effect/Schema";
import { usageText } from "../usage.ts";
import { DaemonUnavailable, ownerFailure, ownerSocketCall } from "./audit.ts";
import { inferenceVerbs } from "./inference.ts";
import {
	emitOutput,
	hasFlag,
	readFlagValue,
	type VerbContext,
	type VerbHandlers,
	writeErrLine,
} from "./support.ts";

const Discovery = Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String });

const cliEntry = () => {
	const script = process.argv[1];
	return script && /\.[cm]?[jt]s$/u.test(script) && existsSync(script)
		? [process.execPath, script]
		: [process.execPath];
};

const privateHome = (home: string) => {
	const stat = lstatSync(home, { throwIfNoEntry: false });
	if (
		stat?.isDirectory() &&
		stat.uid === process.getuid?.() &&
		(stat.mode & 0o777) !== 0o700 &&
		readdirSync(home).length === 0
	)
		chmodSync(home, 0o700);
	try {
		ensureHostLayoutSync(home);
	} catch (error) {
		if (!(error instanceof PrivatePathError)) throw error;
		throw new DaemonUnavailable(
			error.code === "bad_mode"
				? `Hudson cannot use ${error.path} because other people on this computer can open it. Make it private with chmod 700 ${error.path}, then run hudson init again.`
				: error.code === "bad_owner"
					? `Hudson cannot use ${error.path} because it belongs to another user. Choose a folder you own with HUDSON_HOME, then run hudson init again.`
					: `Hudson cannot use ${error.path}: ${error.message}`,
		);
	}
};

async function ownerSession({ layout, home }: VerbContext) {
	const connect = async () => {
		if (!existsSync(layout.daemonJson)) return undefined;
		const discovery = Schema.decodeUnknownOption(Discovery)(
			JSON.parse(readFileSync(layout.daemonJson, "utf8")),
		);
		if (discovery._tag === "None") return undefined;
		const call = await ownerSocketCall(discovery.value, 120000);
		return (await call("host.status", {}).then(
			() => true,
			() => false,
		))
			? call
			: undefined;
	};
	const running = await connect();
	if (running) return running;
	privateHome(home);
	const [command, ...prefix] = cliEntry();
	const child = spawn(command ?? process.execPath, [...prefix, "daemon", "run", "--home", home], {
		detached: true,
		stdio: "ignore",
		env: process.env,
	});
	let exitCode: number | null | undefined;
	child.once("exit", (code) => {
		exitCode = code;
	});
	child.unref();
	const deadline = Date.now() + 60000;
	while (Date.now() < deadline) {
		await Bun.sleep(200);
		const call = await connect();
		if (call) return call;
		if (exitCode !== undefined)
			throw new DaemonUnavailable(
				`The Hudson daemon stopped while starting (exit code ${exitCode ?? "unknown"}). Run hudson daemon run to see why.`,
			);
	}
	throw new DaemonUnavailable("The Hudson daemon did not start within 60 seconds.");
}

export const initVerbs = {
	init: async (context) => {
		try {
			return await init(context);
		} catch (error) {
			return ownerFailure(context.io, context.json, error);
		}
	},
} satisfies VerbHandlers;

async function init(context: VerbContext): Promise<number> {
	const { args, io, json } = context;
	const unknown = args.filter(
		(a, i) =>
			a.startsWith("-") &&
			!["--json", "--no-login", "--name", "--timezone", "--profile"].includes(a) &&
			!["--name", "--timezone", "--profile"].includes(args[i - 1] ?? ""),
	);
	if (unknown.length > 0) {
		writeErrLine(io, usageText("init"));
		return processExitCodes.usage;
	}
	const call = await ownerSession(context);
	const name = readFlagValue(args, "--name");
	const timezone = readFlagValue(args, "--timezone");
	const profileId = readFlagValue(args, "--profile");
	const setup = async () =>
		(await call("account.op", {
			op: "setup",
			args: {
				...(name ? { ownerName: name } : {}),
				...(timezone ? { timezone } : {}),
				...(profileId ? { profileId } : {}),
			},
		})) as { status: string; result?: Record<string, unknown>; detail?: string };
	let receipt = await setup();
	if (
		receipt.status === "applied" &&
		receipt.result?.signedIn !== true &&
		!hasFlag(args, "--no-login")
	) {
		const login = await inferenceVerbs.inference({
			...context,
			command: "inference",
			args: ["login"],
			io: json ? { ...io, stdout: io.stderr } : io,
		});
		if (login !== processExitCodes.clean) return login;
		receipt = await setup();
	}
	if (receipt.status !== "applied" || !receipt.result) {
		writeErrLine(io, `Account setup was refused: ${receipt.detail ?? receipt.status}`);
		return processExitCodes.failed;
	}
	const { accountId, chiefThreadId, signedIn, ownerName } = receipt.result;
	const who = ownerName && ownerName !== "unknown" ? ownerName : "you";
	const zone = receipt.result.timezone;
	emitOutput(
		io,
		json,
		{
			accountId,
			chiefThreadId,
			ownerName,
			timezone: zone,
			signedIn,
			next: "hudson project open chief",
		},
		signedIn
			? `Hudson is ready, and your Chief of staff is set up for ${who} (${zone}).\nNext: run hudson project open to meet your Chief in the browser.`
			: `Hudson is set up for ${who} (${zone}), but no ChatGPT subscription is signed in, so your Chief cannot answer yet.\nNext: run hudson init again to sign in, then hudson project open.`,
	);
	return processExitCodes.clean;
}
