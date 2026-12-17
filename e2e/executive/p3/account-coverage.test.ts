import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { makeSspSession } from "@hudson/client";
import { dialUnixSsp } from "@hudson/platform/ssp-unix";
import { sspMethodTable } from "@hudson/protocol/ssp";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { executive } from "../driver/executive.ts";
import { until } from "../driver/host.ts";

const account = `acct_${"c".repeat(26)}`;

test("a host's silent MCP server reaches the account Chief's room once per outage, and a recovery opens the next outage as a new event", async () => {
	await using stack = new AsyncDisposableStack();
	const { home } = await executive(stack, { scope: account });
	const discovery = JSON.parse(await readFile(join(home.home, "daemon.json"), "utf8")) as {
		ownerSock: string;
		ownerToken: string;
	};
	const scope = Effect.runSync(Scope.make());
	stack.defer(() => Effect.runPromise(Scope.close(scope, Exit.void)));
	const session = await Effect.runPromise(
		makeSspSession({
			hostId: home.hostId,
			candidates: Effect.succeed([
				{ carrier: "unix", address: discovery.ownerSock, hostId: home.hostId },
			]),
			dial: dialUnixSsp(() =>
				Effect.succeed({ path: discovery.ownerSock, token: discovery.ownerToken }),
			),
		}).pipe(Scope.provide(scope)),
	);
	const contract = sspMethodTable["account.coverage.observe"];
	const observe = async (available: boolean, observedAt: number, name = "calendar-mcp") => {
		const params = {
			account,
			host: home.hostId,
			kind: "mcp.silent",
			name,
			available,
			observedAt,
		};
		expect(Schema.is(contract.params as Schema.Codec<unknown>)(params)).toBe(true);
		return Effect.runPromiseExit(
			session.mutate("account.coverage.observe", params, Bun.randomUUIDv7()),
		);
	};
	const accepted = async (available: boolean, observedAt: number, name?: string) => {
		const exit = await observe(available, observedAt, name);
		if (Exit.isFailure(exit)) throw new Error(String(exit.cause));
		expect(Schema.is(contract.result as Schema.Codec<unknown>)(exit.value)).toBe(true);
		expect(exit.value).toEqual({ accepted: true });
	};
	const events = sspMethodTable["events.groups.list"];
	const outages = async () => {
		const params = { target: { kind: "account", id: account } };
		const listed = await Effect.runPromise(session.read("events.groups.list", params));
		expect(Schema.is(events.result as Schema.Codec<unknown>)(listed)).toBe(true);
		const group = (
			listed as { groups: { title: string; count: number; severity: number }[] }
		).groups.find((g) => g.title === "calendar-mcp stopped answering");
		if (group) expect(group.severity).toBe(4);
		return group?.count ?? 0;
	};

	const start = Date.now();
	await accepted(false, start);
	await until(async () => ((await outages()) > 0 ? true : undefined));
	const first = await outages();
	await accepted(false, start + 60_000);
	await accepted(false, start + 30_000);
	await accepted(true, start + 120_000);
	await accepted(true, start + 180_000);
	expect(await outages()).toBe(first);
	await accepted(false, start + 240_000);
	await until(async () => ((await outages()) > first ? true : undefined));

	const elsewhere = await Effect.runPromiseExit(
		session.mutate(
			"account.coverage.observe",
			{
				account,
				host: `host_${"q".repeat(26)}`,
				kind: "connector.refresh_failed",
				name: "mail",
				available: false,
				observedAt: start,
			},
			Bun.randomUUIDv7(),
		),
	);
	expect(Exit.isFailure(elsewhere) && JSON.stringify(elsewhere.cause)).toContain("forbidden");
}, 180_000);
