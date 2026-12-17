import { hostname } from "node:os";
import { createInterface } from "node:readline/promises";
import {
	type EnrollmentContext,
	enrollFromDocument,
	enrollWithDeviceCode,
	type HostUplinkConfig,
	joinWithInvitation,
	readUplinkConfig,
	recoverHostEnrollment,
} from "@hudson/host/enrollment";
import { loadOrCreateHostIdentity } from "@hudson/host/identity";
import { ensureHostLayoutSync } from "@hudson/host/layout";
import { makeEdgeSession } from "@hudson/host/uplink";
import { processExitCodes } from "@hudson/protocol/exit-codes";
import * as Effect from "effect/Effect";
import { usageText } from "../usage.ts";
import { hubRequest } from "./hub-request.ts";
import {
	emitOutput,
	hasFlag,
	readStdinBytes,
	stripFlags,
	type VerbContext,
	type VerbHandler,
	type VerbHandlers,
	writeErrLine,
	writeOutLine,
} from "./support.ts";

type Enroll = (ctx: EnrollmentContext, verb: VerbContext) => Promise<HostUplinkConfig | number>;

async function prompt(verb: VerbContext, question: string): Promise<string> {
	const rl = createInterface({ input: process.stdin, output: process.stderr });
	try {
		return (await rl.question(question, { signal: verb.signal })).trim();
	} finally {
		rl.close();
	}
}

function runEnrollment(enroll: Enroll): VerbHandler {
	return async (verb) => {
		const { layout } = ensureHostLayoutSync(verb.home);
		const identity = await Effect.runPromise(loadOrCreateHostIdentity(layout));
		const ctx: EnrollmentContext = {
			layout,
			identity,
			name: hostname(),
			output: (line) => {
				if (!verb.json) writeOutLine(verb.io, line);
			},
		};
		try {
			const result = await enroll(ctx, verb);
			if (typeof result === "number") return result;
			if (verb.json) writeOutLine(verb.io, JSON.stringify(result));
			return processExitCodes.clean;
		} catch (error) {
			verb.signal.throwIfAborted();
			writeErrLine(verb.io, error instanceof Error ? error.message : String(error));
			return processExitCodes.failed;
		}
	};
}

const run = <A, E>(verb: VerbContext, effect: Effect.Effect<A, E>) =>
	Effect.runPromise(effect, { signal: verb.signal });

const login = runEnrollment(async (ctx, verb) => {
	const positionals = stripFlags(verb.args, new Set(), new Set(["--code", "--json"]));
	const [origin, account, jurisdiction] = positionals;
	if (!hasFlag(verb.args, "--code") || !origin || !account || positionals.length > 3) {
		writeErrLine(verb.io, usageText("login"));
		return processExitCodes.usage;
	}
	if (jurisdiction !== undefined && jurisdiction !== "eu") {
		writeErrLine(verb.io, "Jurisdiction must be eu when given");
		return processExitCodes.usage;
	}
	return run(
		verb,
		enrollWithDeviceCode(ctx, {
			origin,
			account,
			...(jurisdiction === "eu" ? { jurisdiction } : {}),
		}),
	);
});

const join = runEnrollment(async (ctx, verb) => {
	const positionals = stripFlags(verb.args, new Set(), new Set(["--assume-yes", "--json"]));
	const invitation = positionals[0];
	if (positionals.length !== 1 || !invitation) {
		writeErrLine(verb.io, usageText("join"));
		return processExitCodes.usage;
	}
	if (!hasFlag(verb.args, "--assume-yes")) {
		if (!verb.io.isTty) {
			writeErrLine(verb.io, "Host invitation requires a terminal or --assume-yes");
			return processExitCodes.usage;
		}
		if ((await prompt(verb, "Type yes to enrol this host: ")) !== "yes")
			return processExitCodes.failed;
	}
	return run(verb, joinWithInvitation(ctx, invitation));
});

const enrol = runEnrollment(async (ctx, verb) => {
	if (!hasFlag(verb.args, "--stdin") && !hasFlag(verb.args, "--reset")) {
		writeErrLine(verb.io, usageText("enrol"));
		return processExitCodes.usage;
	}
	const text = new TextDecoder().decode(await readStdinBytes(verb.io.stdin));
	let document: unknown;
	try {
		document = JSON.parse(text);
	} catch {
		writeErrLine(verb.io, "Enrollment document must be JSON");
		return processExitCodes.usage;
	}
	return run(verb, enrollFromDocument(ctx, document, hasFlag(verb.args, "--reset")));
});

const recover = runEnrollment(async (ctx, verb) => {
	const positionals = stripFlags(verb.args, new Set(), new Set(["--json"]));
	const [account, origin] = positionals;
	if (positionals.length !== 2 || !account || !origin) {
		writeErrLine(verb.io, usageText("recover"));
		return processExitCodes.usage;
	}
	const code = verb.io.isTty
		? await prompt(verb, "Recovery code: ")
		: new TextDecoder().decode(await readStdinBytes(verb.io.stdin)).trim();
	return run(verb, recoverHostEnrollment(ctx, { origin, account, code }));
});

const status: VerbHandler = async (verb) => {
	const { layout } = ensureHostLayoutSync(verb.home);
	const config = readUplinkConfig(layout);
	if (!config) {
		emitOutput(verb.io, verb.json, { enrolled: false }, "This host is not enrolled in an account.");
		return processExitCodes.clean;
	}
	const identity = await Effect.runPromise(loadOrCreateHostIdentity(layout));
	const session = makeEdgeSession({
		controlOrigin: config.controlOrigin,
		accountId: config.accountId,
		principalId: config.hostPrincipalId,
		dpopPublicKey: identity.signingPublicJwk,
		dpopSigner: identity.signingPrivateKey,
		...(config.jurisdiction !== undefined ? { jurisdiction: config.jurisdiction } : {}),
	});
	const live = await Effect.runPromise(
		session.exchangeToken().pipe(
			Effect.as("authorised" as const),
			Effect.catch((error) => Effect.succeed(error.message)),
		),
	);
	emitOutput(
		verb.io,
		verb.json,
		{ enrolled: true, ...config, controlPlane: live },
		`Enrolled in ${config.accountId} at ${config.controlOrigin} as ${config.hostId} (control plane: ${live}).`,
	);
	return live === "authorised" ? processExitCodes.clean : processExitCodes.serviceUnavailable;
};

const hub: VerbHandler = async (verb) => {
	const [sub, ...rest] = verb.args.filter((a) => a !== "--json");
	const next = { ...verb, args: [...rest, ...(verb.json ? ["--json"] : [])] };
	switch (sub ?? "status") {
		case "status":
			return status(next);
		case "login":
			return login(next);
		case "join":
			return join(next);
		case "enrol":
			return enrol(next);
		case "recover":
			return recover(next);
		case "request":
			return hubRequest(next);
		default:
			writeErrLine(verb.io, usageText("hub"));
			return processExitCodes.usage;
	}
};

export const hubVerbs = {
	hub,
	login,
	recover,
	join,
	enrol,
	"codex-token": async ({ io }) => {
		writeErrLine(io, usageText("codex-token"));
		return processExitCodes.usage;
	},
} satisfies VerbHandlers;
