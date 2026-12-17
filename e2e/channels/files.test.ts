import { expect, test } from "bun:test";
import { sha256Hex } from "@hudson/protocol/canonical";
import { createAccount } from "../edge/admin.ts";
import { startControlPlane } from "../edge/control-plane.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { connectTelegram, startChannelHost, startTelegramDouble, until } from "./driver.ts";

const OWNER_CHAT = 8181;
const REPORT = "Quarter: Q3\nRevenue: 1,204,331\nMargin: 41%\n";

const outputOf = (request: Record<string, unknown>, callId: string) =>
	(request.input as { call_id?: string; output?: string }[]).findLast(
		(item) => item.call_id === callId && typeof item.output === "string",
	)?.output;

const checkFileDelivery = async (kind: "direct" | "errand") => {
	await using clean = new AsyncDisposableStack();
	const model = startResponses((request) => {
		if (outputOf(request, "write-1") === undefined)
			return [
				{
					name: "apply_patch",
					id: "write-1",
					args: {
						input: `*** Begin Patch\n*** Add File: report.txt\n${REPORT.trimEnd()
							.split("\n")
							.map((line) => `+${line}`)
							.join("\n")}\n*** End Patch`,
					},
				},
			];
		const sent = outputOf(request, "send-1");
		if (sent === undefined)
			return [
				{
					name: "send_files",
					id: "send-1",
					args: {
						markdown: "Here is the quarterly report.",
						files: [{ path: "report.txt", name: "q3-report.txt" }],
					},
				},
			];
		return `Done. ${sent}`;
	});
	clean.defer(() => model.endpoint.stop(true));
	const telegram = startTelegramDouble();
	clean.defer(async () => telegram.stop());
	const host = await startChannelHost(`http://127.0.0.1:${model.endpoint.port}/v1`);
	clean.defer(host.stop);
	await connectTelegram(host, telegram, OWNER_CHAT);

	const threadId = "thr_01J9CHAN000000000000000931";
	await host.call("thread.create", {
		threadId,
		kind,
		title: "Reports",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	await host.call("thread.submit", { threadId, text: "Send me the quarterly report." });
	const entries = async () =>
		JSON.stringify(
			await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			}),
		);
	const upload = await until(() => telegram.calls.find((c) => c.method === "sendDocument"), 60000);
	const document = upload.body.document as { filename: string; bytes: Uint8Array };
	expect(String(upload.body.chat_id)).toBe(String(OWNER_CHAT));
	expect(document.filename).toBe("q3-report.txt");
	expect(new TextDecoder().decode(document.bytes)).toBe(REPORT);
	expect(
		await until(async () => ((await entries()).includes("Done.") ? await entries() : undefined)),
	).toContain("q3-report.txt sent to the owner");
	expect(
		telegram.calls.some(
			(c) =>
				c.method === "sendMessage" &&
				typeof c.body.text === "string" &&
				c.body.text.replaceAll("\\", "") === "Here is the quarterly report.",
		),
	).toBe(true);

	await host.crash();
	await host.restart();
	await Bun.sleep(250);
	expect(telegram.calls.filter((c) => c.method === "sendDocument")).toHaveLength(1);
};
test.each(["direct", "errand"] as const)(
	"[%s] a turn sends a workspace file to the owner's Telegram chat with its exact bytes, once across a host restart",
	checkFileDelivery,
	120000,
);

test("the gateway file upload endpoint verifies digests, stores media, and mints a signed download URL", async () => {
	await using stack = new AsyncDisposableStack();
	const cp = await startControlPlane(stack);
	const owner = await createAccount(cp.origin);
	const payload = new TextEncoder().encode(REPORT);
	const digest = sha256Hex(payload);
	const uploadPath = `/v1/accounts/${owner.account}/channels/media`;

	const mismatch = await owner.call("POST", uploadPath, payload, {
		"content-type": "text/plain",
		"x-hudson-sha256": "0".repeat(64),
	});
	expect(mismatch.status).toBe(400);

	const uploaded = await owner.call("POST", uploadPath, payload, {
		"content-type": "text/plain",
		"x-hudson-sha256": digest,
	});
	expect(uploaded.status).toBe(201);
	const meta = (await uploaded.json()) as {
		hash: string;
		r2Key: string;
		bytes: number;
		url: string;
	};
	expect(meta.hash).toBe(digest);
	expect(meta.bytes).toBe(payload.byteLength);
	expect(meta.r2Key).toContain(digest);

	const fetched = await fetch(meta.url);
	expect(fetched.status).toBe(200);
	expect(await fetched.text()).toBe(REPORT);

	const tampered = new URL(meta.url);
	tampered.searchParams.set("ticket", "tampered");
	expect((await fetch(tampered)).status).toBe(403);
}, 30000);
