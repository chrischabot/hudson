import { expect, test } from "bun:test";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { startHost, until } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";

const PROFILE = "prof_aaaaaaaaaaaaaaaaaaaaaaaaaa";

test("a runner carries its daemon's home, so its logs and crash records never reach the user's default home", async () => {
	const { endpoint } = startResponses(() => "Answered here.");
	const host = await startHost(endpoint.url.origin);
	try {
		const threadId = "thr_01J9MANT000000000000000711";
		await host.call("thread.create", { threadId, title: "Home", inferenceProfileId: PROFILE });
		await host.call("thread.submit", { threadId, text: "Where do you write?" });
		await until(async () => {
			const page = await host.call("thread.entries", {
				thread: threadId,
				conversation: "active",
				bodies: "full",
			});
			return JSON.stringify(page).includes("Answered here.") ? true : undefined;
		}, 30000);
		const runner = (await host.call("thread.get", { threadId })).activeRunner as { pid: number };
		const environ = existsSync(`/proc/${runner.pid}/environ`)
			? readFileSync(`/proc/${runner.pid}/environ`, "utf8").split("\0")
			: Bun.spawnSync(["ps", "-wwE", "-o", "command=", "-p", String(runner.pid)])
					.stdout.toString()
					.split(" ");
		expect(environ).toContain(`HUDSON_HOME=${realpathSync(host.home)}`);
	} finally {
		await host.stop();
		endpoint.stop(true);
	}
}, 60000);
