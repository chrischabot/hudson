import { expect, test } from "bun:test";
import { chromeRoom, visibleReceipt } from "../driver/front-room.ts";
import { startHost, until } from "../driver/host.ts";
import {
	frontThreadId,
	installFront,
	opsThreadId,
	profileId,
	projectId,
} from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { startResponses } from "../fixtures/responses.ts";

test("J16 a paired Telegram card crosses the encrypted offer and live host, while an unpaired reply confers no authority", async () => {
	await using resources = new AsyncDisposableStack();
	const edge = pairedEdge(resources),
		model = startResponses();
	resources.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin, "unqualified", edge.config);
	resources.defer(host.stop);
	const carrier = await edge.attach(host);
	const op = (op: string, args: Record<string, unknown> = {}) =>
		host.call("project.op", { projectId, op, args });
	await host.call("mission.network.configure", {
		projectId,
		profileId,
		homeHostId: host.hostId,
		ops: { threadId: opsThreadId, hostId: host.hostId, epoch: 1 },
		peers: [],
	});
	await op("project_init", { name: "Channel decision", goal: "Approve only from a paired owner." });
	await host.call("thread.create", {
		threadId: opsThreadId,
		projectId,
		role: "ops",
		inferenceProfileId: profileId,
	});
	await installFront(host);
	await op("decision_open", {
		decisionId: "release",
		foldKey: "release",
		question: "Release the revision?",
		options: ["Ship", "Wait"],
		authority: "owner",
	});
	const state = async () => (await op("room_state")).result as { cards: unknown[] };

	const post = await until(async () => carrier.posts[0]);
	expect(await carrier.choose(0, 9001, post)).toBe(false);
	const cards = (await state()).cards as { id: string; version: number; digest: string }[];
	const displayed = cards.map(({ id, version, digest }) => ({ id, version, digest }));
	const front = await chromeRoom(resources, host, frontThreadId);
	await visibleReceipt(front.page, front.page.getByText("Release the revision?", { exact: true }));
	const ops = await chromeRoom(resources, host, opsThreadId);
	expect(
		(
			await ops.page.request.get(new URL("/room/state", ops.page.url()).href, {
				headers: await (
					await ops.page.waitForRequest((r) => new URL(r.url()).pathname === "/room/project")
				).allHeaders(),
			})
		).status(),
	).toBe(403);
	await expect(
		host.call("room.answer", {
			scope: projectId,
			thread: opsThreadId,
			seat: { thread: frontThreadId, epoch: 1, generation: 1, host: host.hostId },
			reply: { text: "Ship", displayed },
		}),
	).rejects.toThrow();
	await carrier.choose(0, 1001, post);
	await until(async () =>
		edge.acks.length === 1 && !(await state()).cards.length ? true : undefined,
	);
	const entries = await host.call("thread.entries", {
		thread: frontThreadId,
		conversation: "active",
		bodies: "full",
	});
	expect(JSON.stringify(entries)).toContain("channel");
	const long = {
		thread: opsThreadId,
		generation: 1,
		effectKey: "wide",
		expiresMs: Date.now() + 60000,
		action: {
			op: "disclose",
			recipient: "ops",
			fields: Array.from({ length: 6 }, (_, i) => String(i) + "_".repeat(470)),
			payloadDigest: "a".repeat(64),
		},
	};
	await op("decision_open", {
		decisionId: "wide",
		foldKey: "wide",
		authority: "owner",
		question: "Disclose the records?",
		options: ["Wait", "Disclose"],
		approval: { option: "Disclose", terms: long },
	});
	const fallback = await until(async () => carrier.posts[1]);
	expect(fallback.keyboard.flat()).toEqual([
		{
			text: "Open in Hudson",
			url: `https://hudson.test/p/${projectId}?decisionId=wide&revision=1`,
		},
	]);
	expect(fallback.buttons).toHaveLength(0);
	const rejected = await carrier.pressLegacyButton("wide", 1, fallback);
	expect(rejected.cardOutcomes).toEqual([{ kind: "reply", text: "Open in Hudson to respond" }]);
	expect(rejected.intakeOutcomes).toEqual([]);
	expect(edge.acks).toHaveLength(1);
	expect(JSON.stringify(fallback)).toContain(`https://hudson.test/p/${projectId}`);
	expect((await state()).cards).toHaveLength(1);
}, 30000);

test("J16 two Projects in one paired DM keep separate answers to the same decision ID", async () => {
	await using resources = new AsyncDisposableStack();
	const edge = pairedEdge(resources),
		model = startResponses();
	resources.defer(() => model.endpoint.stop(true));
	const home = await startHost(model.endpoint.url.origin, "unqualified", edge.config);
	resources.defer(home.stop);
	const carrier = await edge.attach(home);
	const other = `${projectId.slice(0, -2)}28`;
	const state = async (scope: string) =>
		(
			(await home.call("project.op", { projectId: scope, op: "room_state", args: {} })).result as {
				cards: unknown[];
			}
		).cards;
	for (const [i, scope] of [projectId, other].entries()) {
		const thread = frontThreadId.slice(0, -2) + (i === 0 ? "81" : "82");
		await home.call("mission.network.configure", {
			projectId: scope,
			profileId,
			homeHostId: home.hostId,
			ops: {
				threadId: opsThreadId.slice(0, -2) + (i === 0 ? "83" : "84"),
				hostId: home.hostId,
				epoch: 1,
			},
			peers: [],
		});
		await home.call("project.op", {
			projectId: scope,
			op: "project_init",
			args: { name: `Release ${i}`, goal: "Release independently" },
		});
		await installFront(home, scope, thread);
		await home.call("project.op", {
			projectId: scope,
			op: "decision_open",
			args: {
				decisionId: "release",
				foldKey: "release",
				question: `Release project ${i}?`,
				options: ["Ship", "Hold"],
				authority: "owner",
			},
		});
	}
	const a = await carrier.post("Release project 0?"),
		b = await carrier.post("Release project 1?");
	const [buttonA] = a.buttons;
	const [buttonB] = b.buttons;
	if (!buttonA || !buttonB) throw new Error("Expected buttons on both channel posts");
	expect(buttonA.value.split(":")[1]).not.toBe(buttonB.value.split(":")[1]);
	await carrier.choose(1, 1001, b);
	await until(async () =>
		edge.acks.length === 1 && (await state(other)).length === 0 ? true : undefined,
	);
	expect(await state(projectId)).toHaveLength(1);
	await carrier.choose(0, 1001, a);
	await until(async () =>
		edge.acks.length === 2 && (await state(projectId)).length === 0 ? true : undefined,
	);
}, 30000);
