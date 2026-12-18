import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";
const BOOKING = "thr_01J9MANT000000000000000021";
const VAULT = "thr_01J9MANT000000000000000022";
const SECRET = "kestrel-4417-orchard";
const CODE = "table-nine-lantern";

const holds = (home: string, words: string) =>
	readdirSync(home, { recursive: true, encoding: "utf8" })
		.map((name) => join(home, name))
		.filter((path) => statSync(path, { throwIfNoEntry: false })?.isFile())
		.filter((path) => readFileSync(path).includes(words));

test("MC26 MC44 A59 two servers ask for the same field at once, and each answer reaches only the server that asked, with no way to type a protected value", async () => {
	await using clean = new AsyncDisposableStack();
	const dir = await mkdtemp(join(tmpdir(), "hh-forms-"));
	clean.defer(() => rm(dir, { recursive: true, force: true }));
	const { endpoint, requests } = startResponses((request) => {
		const input = request.input as { readonly call_id?: string; readonly output?: unknown }[];
		const server = /Confirm with (booking|vault)/u.exec(JSON.stringify(input))?.[1];
		const output = (id: string) =>
			input.find((item) => item.call_id === id && item.output !== undefined)?.output;
		if (!server) return "Ready.";
		if (output("search") === undefined)
			return [{ name: "tool_search", id: "search", args: { query: `select:${server}__confirm` } }];
		if (output("confirm") === undefined)
			return [
				{
					name: "call_tool",
					id: "confirm",
					args: { name: `${server}__confirm`, arguments: {} },
				},
			];
		return `Heard back: ${JSON.stringify(output("confirm"))}`;
	});
	clean.defer(() => endpoint.stop(true));
	const host = await startHost(endpoint.url.origin);
	clean.defer(host.stop);
	const log = (server: string) => join(dir, `${server}.log`);
	const answers = async (server: string) =>
		existsSync(log(server))
			? (await readFile(log(server), "utf8"))
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line) as unknown)
			: [];
	for (const [server, field] of [
		["booking", "ordinary"],
		["vault", "protected"],
	] as const)
		await host.call("capability.server.save", {
			name: server,
			entry: {
				transport: {
					type: "stdio",
					command: process.execPath,
					args: [join(import.meta.dir, "../mission-control/form-server.ts"), log(server), field],
				},
			},
			gesture: Buffer.from(crypto.getRandomValues(new Uint8Array(64))).toString("base64url"),
		});
	const asked = (threadId: string) =>
		host.call("interaction.list", { threadId }) as Promise<{
			readonly interactions: readonly { readonly id: string; readonly status: string }[];
		}>;
	const open = (threadId: string) =>
		until(async () => {
			const { interactions } = await asked(threadId);
			return interactions.find(({ status }) => status === "open");
		}, 40_000);
	for (const [threadId, server] of [
		[BOOKING, "booking"],
		[VAULT, "vault"],
	] as const) {
		await host.call("thread.create", { threadId, title: server, inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: `Confirm with ${server}.` });
	}
	const forms = { booking: await open(BOOKING), vault: await open(VAULT) };

	const { page: booking } = await chromeRoom(clean, host, BOOKING);
	const vault = await booking.context().newPage();
	await vault.goto(new URL(`/t/${VAULT}`, booking.url()).href);
	const cardIn = (page: typeof booking) => page.locator('[data-slot="thread-questionnaire-host"]');
	const [ordinary, guarded] = [cardIn(booking), cardIn(vault)];
	for (const card of [ordinary, guarded])
		await card.getByText("What is the code?", { exact: true }).waitFor();
	expect(await ordinary.textContent()).toContain("booking");
	expect(await guarded.textContent()).toContain("vault");
	expect(await guarded.textContent()).toContain("private field");
	expect(await guarded.getByRole("textbox").count()).toBe(0);
	expect(await guarded.getByText("Answer", { exact: true }).count()).toBe(0);

	await ordinary.getByText("Answer", { exact: true }).click();
	await ordinary.getByRole("button", { name: "Next", exact: true }).click();
	const code = ordinary.getByRole("textbox", { name: "Code" });
	await code.fill(CODE);

	const accept = (threadId: string, interactionId: string) =>
		host.call("interaction.answer", {
			threadId,
			interactionId,
			revision: 1,
			resolution: { kind: "elicitation", action: "accept", content: { code: SECRET } },
		});
	await expect(accept(VAULT, forms.vault.id)).rejects.toThrow("sign-in flow for private fields");
	await expect(accept(BOOKING, forms.vault.id)).rejects.toThrow("does not match the open request");
	await guarded.getByText("Decline", { exact: true }).click();
	await guarded.getByRole("button", { name: "Submit", exact: true }).click();
	await until(async () => ((await answers("vault")).length > 0 ? true : undefined), 40_000);
	await vault.getByText(/Heard back: .*The owner chose decline/u).waitFor({ timeout: 40_000 });
	expect(await answers("booking")).toEqual([]);
	expect((await open(BOOKING)).id).toBe(forms.booking.id);
	expect(await code.inputValue()).toBe(CODE);

	await ordinary.getByRole("button", { name: "Submit", exact: true }).click();
	await booking.getByText(/Heard back: .*The owner chose accept/u).waitFor({ timeout: 40_000 });
	expect(await answers("booking")).toEqual([{ action: "accept", content: { code: CODE } }]);
	expect(await answers("vault")).toEqual([expect.objectContaining({ action: "decline" })]);
	expect(JSON.stringify(await answers("vault"))).not.toContain(CODE);

	const said = await host.call("thread.entries", {
		thread: VAULT,
		conversation: "active",
		bodies: "full",
	});
	expect(JSON.stringify(said)).not.toContain(CODE);
	expect(requests.filter((request) => request.includes(SECRET))).toEqual([]);
	expect(holds(host.home, CODE)).not.toEqual([]);
	expect(holds(host.home, SECRET)).toEqual([]);
}, 180_000);
