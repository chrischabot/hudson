import { expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { base64UrlEncode, p256Keygen, x25519Keygen } from "@hudson/protocol/crypto";
import { sspMethodTable } from "@hudson/protocol/ssp";
import { membershipEntryHash } from "@hudson/protocol/trust";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createAccount, principalId } from "./admin.ts";
import { type Discovery, hudson, startDaemon } from "./cli.ts";
import { startControlPlane } from "./control-plane.ts";

async function ownerSession(stack: AsyncDisposableStack, discovery: Discovery) {
	const scope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const session = await Effect.runPromise(
		makeSspSession({
			hostId: discovery.hostId,
			candidates: Effect.succeed([
				{ carrier: "unix", address: discovery.ownerSock, hostId: discovery.hostId },
			]),
			dial: dialUnixSsp(() =>
				Effect.succeed({ path: discovery.ownerSock, token: discovery.ownerToken }),
			),
		}).pipe(Scope.provide(scope)),
	);
	const conforming = (method: keyof typeof sspMethodTable, params: unknown, result: unknown) => {
		const contract = sspMethodTable[method];
		expect(Schema.is(contract.params as Schema.Codec<unknown>)(params)).toBe(true);
		expect({
			method,
			conforms: Schema.is(contract.result as Schema.Codec<unknown>)(result),
		}).toEqual({ method, conforms: true });
		// biome-ignore lint/suspicious/noExplicitAny: the result was just checked against its protocol schema
		return result as any;
	};
	return {
		read: async (method: keyof typeof sspMethodTable, params: Record<string, unknown>) =>
			conforming(method, params, await Effect.runPromise(session.read(method, params))),
		refusal: async (method: keyof typeof sspMethodTable, params: Record<string, unknown>) => {
			const exit = await Effect.runPromiseExit(
				sspMethodTable[method].mutation
					? session.mutate(method, params, Bun.randomUUIDv7())
					: session.read(method, params),
			);
			if (Exit.isSuccess(exit))
				throw new Error(`${method} succeeded: ${JSON.stringify(exit.value)}`);
			const error = Exit.findErrorOption(exit);
			if (error._tag === "None") throw new Error(`${method} died`);
			return error.value as { readonly code: string; readonly message: string };
		},
	};
}

const deviceRecord = (name: string) => ({
	principalId: principalId(),
	kind: "device",
	role: "member",
	name,
	sig: p256Keygen().jwk,
	kx: p256Keygen().jwk,
	nx: base64UrlEncode(x25519Keygen().publicKey),
	capabilities: [],
	notAfter: null,
	via: "pairing",
});

test("a device reads the account's membership log through its host, which fetches it from the control plane and serves only a chain it has verified, while appends stay with admin devices", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const home = await mkdtemp(join(tmpdir(), "hh-edge-log-"));
	const invite = await owner.inviteHost();
	const [joined] = await Promise.all([
		hudson(home, ["join", invite.link, "--assume-yes", "--json"]),
		invite.welcome(),
	]);
	expect(joined.code, joined.stderr).toBe(0);
	const daemon = await startDaemon(stack, home);
	const host = await ownerSession(stack, daemon.discovery);

	const hubLog = await owner.refreshLog();
	const whole = await host.read("log.entries", { after: -1 });
	expect(whole.entries).toEqual(hubLog);
	expect(whole.head).toEqual({
		seq: hubLog.length - 1,
		hash: membershipEntryHash(hubLog[hubLog.length - 1]),
	});
	expect(
		(await host.read("log.entries", { after: 0 })).entries.map((e: { seq: number }) => e.seq),
	).toEqual(hubLog.slice(1).map((e) => e.seq));

	const tablet = await owner.admit(deviceRecord("Kitchen Tablet"));
	const relayed = await host.refusal("log.push", { entries: [tablet] });
	expect(relayed.code).toBe("unsupported");
	expect(relayed.message).toContain("cp:membership");
	expect((await owner.refreshLog()).length).toBe(hubLog.length);

	const appended = await owner.call("POST", `/v1/accounts/${owner.account}/log`, {
		entries: [tablet],
	});
	expect(appended.status).toBe(200);
	expect(await host.read("log.entries", { after: tablet.seq - 1 })).toEqual({
		head: { seq: tablet.seq, hash: membershipEntryHash(tablet) },
		entries: [tablet],
	});
	expect(await host.read("log.entries", { after: tablet.seq })).toEqual({
		head: { seq: tablet.seq, hash: membershipEntryHash(tablet) },
		entries: [],
	});
	expect((await host.refusal("log.entries", { after: -2 })).code).toBe("invalid");

	const loneHome = await mkdtemp(join(tmpdir(), "hh-edge-log-lone-"));
	const lone = await startDaemon(stack, loneHome);
	const unenrolled = await ownerSession(stack, lone.discovery);
	const refused = await unenrolled.refusal("log.entries", { after: -1 });
	expect(refused.code).toBe("unavailable");
	expect(refused.message).toContain("not enrolled with a control plane");
}, 180_000);
