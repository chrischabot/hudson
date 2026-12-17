import { describe, expect, test } from "bun:test";
import { readdirSync } from "node:fs";
import { join } from "node:path";

const controlRoot = join(import.meta.dir, "..");

async function requiredSecrets(): Promise<readonly string[]> {
	const config = JSON.parse(await Bun.file(join(controlRoot, "wrangler.jsonc")).text()) as {
		readonly secrets?: { readonly required?: readonly string[] };
	};
	return config.secrets?.required ?? [];
}

async function bindingsReadByWorker(): Promise<ReadonlySet<string>> {
	const names = new Set<string>();
	const sourceDir = join(controlRoot, "src");
	for (const file of readdirSync(sourceDir)) {
		if (!file.endsWith(".ts")) continue;
		const source = await Bun.file(join(sourceDir, file)).text();
		for (const match of source.matchAll(/\benv\.([A-Z][A-Z0-9_]+)\b/g)) {
			if (match[1]) names.add(match[1]);
		}
	}
	return names;
}

describe("control deployment secrets", () => {
	test("every secret the deployment requires is a binding the worker reads", async () => {
		const read = await bindingsReadByWorker();
		const required = await requiredSecrets();
		expect(required.length).toBeGreaterThan(0);
		expect(required.filter((name) => !read.has(name))).toEqual([]);
	});

	test("the Web Push identity the worker reads is required by the deployment", async () => {
		const read = await bindingsReadByWorker();
		const required = new Set(await requiredSecrets());
		const vapid = [...read].filter((name) => name.includes("VAPID"));
		expect(vapid.sort()).toEqual([
			"PUSH_VAPID_PRIVATE_KEY",
			"PUSH_VAPID_PUBLIC_KEY",
			"PUSH_VAPID_SUBJECT",
		]);
		expect(vapid.filter((name) => !required.has(name))).toEqual([]);
	});
});
