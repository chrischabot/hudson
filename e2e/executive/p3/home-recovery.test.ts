import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { canonicalJson } from "@hudson/protocol/canonical";
import { executive, homeOps } from "../driver/executive.ts";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import {
	frontThreadId,
	installFront,
	opsThreadId,
	projectCli,
	projectId,
} from "../driver/mission.ts";

const enrolment = () => {
	const keys = generateKeyPairSync("ed25519");
	return {
		keys,
		publicKey: keys.publicKey.export({ type: "spki", format: "der" }).toString("base64url"),
	};
};

for (const scope of [projectId, `acct_${"a".repeat(26)}`])
	test(`J26 moving a source-enrolled ${scope.slice(0, 4)} Home installs a working quiet guard and sweep clock`, async () => {
		await using stack = new AsyncDisposableStack();
		const { home, hosts, op } = await executive(stack, { scope, hosts: 2 });
		const dest = hosts[1];
		if (!dest) throw new Error("Missing second host");
		const source = "moved-source",
			original = enrolment();
		await op("room_source", { source, publicKey: original.publicKey });
		expect(await projectCli(home, "move", scope, dest.hostId, "1")).toMatchObject({
			homeEpoch: 2,
			to: dest.hostId,
		});
		const moved = homeOps(dest, scope);
		const backup = await projectCli(dest, "backup", scope);
		await moved.op("room_source", { source, publicKey: null });
		expect(await projectCli(dest, "restore", scope, backup.backupId)).toMatchObject({
			backupId: backup.backupId,
		});
		const signal = {
			source,
			id: "after-restore",
			fingerprint: "incident",
			severity: 5,
			class: "security",
			subject: "Enrolled source active after restore",
		};
		const submit = (signer = original.keys.privateKey) =>
			moved.op("room_signal", {
				signal,
				signature: sign(null, Buffer.from(canonicalJson([scope, signal])), signer).toString(
					"base64url",
				),
			});
		await expect(submit()).rejects.toThrow();
		const replacement = enrolment();
		await moved.op("room_source", { source, publicKey: replacement.publicKey });
		expect((await submit(replacement.keys.privateKey)).result).toBeDefined();
		expect((await moved.op("room_state")).result).toMatchObject({
			notices: [{ class: "alert", body: { groups: [{ subject: signal.subject }] } }],
		});
		const lease = await moved.result<{ expiresMs: number }>("room_presence", {
			surface: "phone",
			typing: true,
		});
		expect(lease.expiresMs).toBeGreaterThan(Date.now() + 73000);
	}, 30000);

test("J04 owner-only settlements remain private and pending across suspension, then page after the observed sequence", async () => {
	await using stack = new AsyncDisposableStack();
	const gate = Promise.withResolvers<void>(),
		arrived = Promise.withResolvers<void>();
	const inputs: string[] = [],
		opsInputs: string[] = [];
	let count = 0;
	const p = await executive(stack, {
		script: async (body) => {
			const role = String(body.instructions);
			if (role.includes("Execute the assigned mission")) {
				arrived.resolve();
				await gate.promise;
				return `Owner confidential settlement ${++count}`;
			}
			if (role.includes("Coordinate missions")) opsInputs.push(JSON.stringify(body.input));
			if (role.includes("You manage this project")) inputs.push(JSON.stringify(body.input));
			return "NO_REPLY";
		},
	});
	stack.defer(gate.resolve);
	await installFront(p.home);
	const page = (after?: number) =>
		p.result<{ seq: number; rows: unknown[] }>(
			"room_briefings",
			after === undefined ? {} : { after },
		);
	const next = (after?: number) =>
		until(async () => {
			const r = await page(after);
			return r.rows.length ? r : undefined;
		});
	const id = (i: number) => `01J9MANT0000000000000000${String(i)}`;
	const start = (i: number) =>
		p.dispatch(id(i), `thr_${id(i)}`, `Prepare owner-only settlement ${i}`);
	await start(71);
	await arrived.promise;
	expect(await p.op("project_pause")).toMatchObject({ status: "applied" });
	gate.resolve();
	await p.briefing("Owner confidential settlement 1");
	expect(await page()).toMatchObject({ seq: 0, rows: [] });
	expect(await p.op("project_archive")).toMatchObject({ status: "applied" });
	expect((await page()).rows).toEqual([]);
	await p.op("project_resume");
	const first = await next();
	expect(JSON.stringify(first.rows)).toContain("Owner confidential settlement 1");
	await start(72);
	await p.briefing("Owner confidential settlement 2");
	const fresh = await next(first.seq);
	expect(JSON.stringify(fresh.rows)).toContain("Owner confidential settlement 2");
	expect(JSON.stringify(fresh.rows)).not.toContain("Owner confidential settlement 1");
	expect((await page(fresh.seq)).rows).toEqual([]);
	await p.home.crash();
	await p.home.restart();
	expect(await p.transcript(frontThreadId)).not.toContain("Owner confidential");
	const checkIn = "Which assignments are still active?";
	await p.home.call("thread.submit", { thread: frontThreadId, text: checkIn });
	await until(async () => (inputs.some((raw) => raw.includes(checkIn)) ? true : undefined));
	expect(inputs.join(" ")).not.toContain("Owner confidential");
	await until(async () =>
		opsInputs.some((raw) => raw.includes(id(72)) && raw.includes("settled")) ? true : undefined,
	);
	expect(opsInputs.join(" ")).not.toContain("Owner confidential settlement");
}, 30000);

test("J04 a personal settlement is visible in the owner's Chief room and private across both executive transcripts", async () => {
	await using stack = new AsyncDisposableStack();
	const scope = `acct_${"c".repeat(26)}`,
		secret = "Verified private family arrangement.",
		seen: string[] = [];
	const p = await executive(stack, {
		scope,
		script: (body) => {
			if (String(body.instructions).includes("Execute the assigned mission")) return secret;
			seen.push(JSON.stringify(body.input));
			return "NO_REPLY";
		},
	});
	await installFront(p.home, scope);
	const browser = await chromeRoom(stack, p.home, frontThreadId);
	await browser.page.goto(new URL("/chief", browser.page.url()).href);
	const id = "01J9MANT000000000000000042";
	await p.dispatch(id, `thr_${id}`, "Finish the private arrangement");
	await visibleReceipt(browser.page, browser.page.getByText(secret, { exact: true }));
	await until(async () =>
		seen.some((raw) => raw.includes(id) && raw.includes("settled")) ? true : undefined,
	);
	const checkIn = "Show my schedule.";
	await p.home.call("thread.submit", { thread: frontThreadId, text: checkIn });
	await until(async () => (seen.some((raw) => raw.includes(checkIn)) ? true : undefined));
	for (const thread of [frontThreadId, opsThreadId])
		expect(await p.transcript(thread)).not.toContain(secret);
	expect(seen.join(" ")).not.toContain(secret);
}, 30000);
