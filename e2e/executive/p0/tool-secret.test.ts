import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { startHost, until } from "../driver/host.ts";
import { startResponses } from "../fixtures/responses.ts";

const SECRET = "wx-live-7f3c9a1e5b2d4c6f8a0e";

async function filesUnder(root: string): Promise<string[]> {
	const entries = await readdir(root, { withFileTypes: true, recursive: true }).catch(() => []);
	return entries.filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));
}

test("An owner saves a tool secret, a runner tool resolves it by name and no plaintext is persisted", async () => {
	await using clean = new AsyncDisposableStack();
	const lookups: string[] = [];
	const model = startResponses((request) => {
		const input = request.input as { role?: string; call_id?: string; output?: string }[];
		const turn = input.slice(input.findLastIndex((i) => i.role === "user") + 1);
		const answered = (prefix: string) =>
			turn.find((i) => typeof i.output === "string" && i.call_id?.startsWith(prefix));
		const secret = answered("secret-");
		if (secret?.output) {
			lookups.push(secret.output);
			return `Secret lookup: ${secret.output}`;
		}
		const n = lookups.length + 1;
		return answered("search-")
			? [
					{
						name: "call_tool",
						id: `secret-${n}`,
						args: {
							name: "secrets_request",
							arguments: { name: "WEATHER_API_KEY", purpose: "Read the forecast" },
						},
					},
				]
			: [{ name: "tool_search", id: `search-${n}`, args: { query: "select:secrets_request" } }];
	});
	clean.defer(() => model.endpoint.stop(true));
	const host = await startHost(model.endpoint.url.origin);
	clean.defer(() => host.stop());
	const threadId = "thr_01J9MANT000000000000000061";
	await host.call("thread.create", {
		threadId,
		title: "Forecast",
		inferenceProfileId: "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa",
	});
	const turn = async (text: string, count: number) => {
		await host.call("thread.submit", { thread: threadId, text });
		return until(async () => (lookups.length >= count ? lookups[count - 1] : undefined), 30000);
	};

	expect(await turn("Look up the weather key before it is saved.", 1)).toContain("missing");

	const saved = await host.call("capability.secret.set", {
		name: "WEATHER_API_KEY",
		value: SECRET,
	});
	expect(saved.handle).toEqual(expect.any(String));
	expect(JSON.stringify(saved)).not.toContain(SECRET);
	const listed = await host.call("capability.secret.list");
	expect(listed.secrets).toEqual([
		expect.objectContaining({ name: "WEATHER_API_KEY", setAt: expect.any(Number), usedBy: [] }),
	]);
	expect(JSON.stringify(listed)).not.toContain(SECRET);

	const available = await turn("Look up the weather key now.", 2);
	expect(available).toContain('"status":"available"');
	expect(available).toContain(String(saved.handle));
	expect(available).not.toContain(SECRET);

	const persisted = await filesUnder(host.home);
	expect(persisted.length).toBeGreaterThan(0);
	const needle = Buffer.from(SECRET);
	for (const file of persisted) {
		const bytes = await readFile(file).catch(() => Buffer.alloc(0));
		expect({ file, leaked: bytes.includes(needle) }).toEqual({ file, leaked: false });
	}
	expect(model.requests.join("\n")).not.toContain(SECRET);

	expect(await host.call("capability.secret.delete", { name: "WEATHER_API_KEY" })).toEqual({});
	expect((await host.call("capability.secret.list")).secrets).toEqual([]);
	await expect(host.call("capability.secret.delete", { name: "WEATHER_API_KEY" })).rejects.toThrow(
		"No tool secret",
	);
	expect(await turn("Look up the weather key after deletion.", 3)).toContain("missing");
}, 90000);
