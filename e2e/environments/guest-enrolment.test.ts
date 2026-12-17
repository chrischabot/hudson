import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { signContainerEnrollment } from "@hudson/host/environments";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const image = `registry.example/hudson-guest@sha256:${"c".repeat(64)}`;

const foreignKey = () =>
	generateKeyPairSync("ed25519", {
		publicKeyEncoding: { type: "spki", format: "pem" },
		privateKeyEncoding: { type: "pkcs8", format: "pem" },
	});

test("SYS-30: a container guest runs work only under a certificate its parent signed, and refuses forged ones", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const box = await parent.call("container.create", { name: "lab", engine: "docker", image });
	const id = String(box.containerHostId);
	const enrolled = () =>
		until(async () => {
			const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
			const enrolment = (detail?.facts as Record<string, unknown> | undefined)?.enrolment;
			return detail?.state === "ready" && enrolment ? detail : undefined;
		}, 45000);
	const guest = await enrolled();
	expect(structuredClone((guest.facts as Record<string, unknown>).enrolment)).toMatchObject({
		epoch: 1,
		principalId: expect.any(String),
		expiresAtMs: expect.any(Number),
	});
	const listed = (await parent.call("environment.list")).containers as Record<string, unknown>[];
	expect(listed.find((c) => c.containerHostId === id)).toMatchObject({
		hostId: guest.hostId,
		enrolment: { epoch: 1 },
	});

	const placed = await parent.call("thread.create", {
		threadId: "thr_01J9MANT000000000000000E40",
		title: "Placed in the lab",
		placement: { host: id },
	});
	expect(placed.hostId).toBe(guest.hostId);

	const route = doubles.viaProxy(parent.home, id);
	const principal = String(
		(guest.facts as { enrolment: { principalId: string } }).enrolment.principalId,
	);
	const forge = (over: Partial<Parameters<typeof signContainerEnrollment>[0]>) =>
		signContainerEnrollment({
			accountId: "acct_forged",
			parentHostId: parent.hostId,
			containerHostId: id,
			guestPrincipal: principal,
			epoch: 1,
			nowMs: Date.now(),
			parentPrivateKeyPem: foreignKey().privateKey,
			...over,
		});
	await expect(route("host.enrol", { enrolment: forge({}) })).rejects.toThrow(
		/refused the enrolment certificate: its parent signature is invalid/u,
	);
	await expect(
		route("host.enrol", {
			enrolment: forge({ containerHostId: "cth_01J9MANT000000000000000000" }),
		}),
	).rejects.toThrow(/names another container/u);
	await expect(
		route("host.enrol", { enrolment: forge({ parentHostId: "hst_01J9MANT000000000000000000" }) }),
	).rejects.toThrow(/issued by another parent host/u);
	await expect(route("host.enrol", { enrolment: { epoch: 1 } })).rejects.toThrow(/refused/u);

	expect(await parent.call("container.stop", { containerHostId: id })).toMatchObject({
		state: "stopped",
	});
	const pinPath = join(doubles.dir, "volumes", `hudson-${id}-home`, "parent.json");
	const pin = JSON.parse(await readFile(pinPath, "utf8")) as Record<string, string>;
	expect(pin).toMatchObject({ parentHostId: parent.hostId, containerHostId: id });
	await writeFile(pinPath, JSON.stringify({ ...pin, parentKeyPem: foreignKey().publicKey }));

	await parent.call("container.start", { containerHostId: id });
	const refused = await until(async () => {
		const detail = await parent.call("host.detail", { host: id }).catch(() => undefined);
		const facts = (detail?.facts ?? {}) as Record<string, unknown>;
		return typeof facts.enrolmentProblem === "string" ? detail : undefined;
	}, 45000);
	expect(refused.facts).not.toHaveProperty("enrolment");
	expect((refused.facts as Record<string, string>).enrolmentProblem).toMatch(
		/signature is invalid/u,
	);
	await expect(
		parent.call("thread.create", {
			threadId: "thr_01J9MANT000000000000000E41",
			title: "Refused",
			placement: { host: id },
		}),
	).rejects.toThrow(/is not enrolled: it refused its certificate/u);

	await writeFile(pinPath, JSON.stringify(pin));
	await parent.call("container.stop", { containerHostId: id });
	await parent.call("container.start", { containerHostId: id });
	await enrolled();
	await parent.call("thread.create", {
		threadId: "thr_01J9MANT000000000000000E42",
		title: "Admitted again",
		placement: { host: id },
	});
}, 240000);
