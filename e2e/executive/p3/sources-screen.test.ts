import { expect, test } from "bun:test";
import { chromeRoom } from "../driver/front-room.ts";
import { until } from "../driver/host.ts";
import { installFront, projectId, startMissionProject } from "../driver/mission.ts";
import { pairedEdge } from "../driver/paired-edge.ts";
import { startResponses } from "../fixtures/responses.ts";

test(
	"The owner adds a webhook source from the project's Sources screen, sees its delivery land, pauses it and removes it",
	async () => {
		await using clean = new AsyncDisposableStack();
		const provider = startResponses(() => "NO_REPLY");
		clean.defer(() => provider.endpoint.stop(true));
		const edge = pairedEdge(clean, `acct_${"c".repeat(26)}`);
		const { home } = await startMissionProject(
			clean,
			provider.endpoint.url.origin,
			1,
			undefined,
			projectId,
			edge.config,
		);
		const thread = await installFront(home, projectId);
		await edge.bind(home);
		const target = { kind: "project", id: projectId };
		const { page } = await chromeRoom(clean, home, thread);

		await page.locator('[data-slot="thread-menu-trigger"]').click();
		await page.locator('[data-slot="room-sources-link"]').click();
		const screen = page.locator('[data-slot="sources-screen"]');
		await screen.getByText("No sources yet.").waitFor();
		expect(await page.evaluate(() => location.pathname)).toBe(`/p/${projectId}/sources`);
		await screen.getByRole("combobox", { name: "Provider" }).selectOption("sentry");
		await screen.getByRole("button", { name: "Add source" }).click();
		await page
			.getByRole("alert")
			.filter({ hasText: "Agree that this source may alert this room" })
			.waitFor();
		await screen.getByRole("textbox", { name: "Settings as JSON (optional)" }).fill("{oops");
		await screen
			.getByRole("checkbox", { name: "Let this source alert this room with what it sends" })
			.check();
		await screen.getByRole("button", { name: "Add source" }).click();
		await page.getByRole("alert").filter({ hasText: "Settings must be valid JSON." }).waitFor();
		await screen.getByRole("textbox", { name: "Settings as JSON (optional)" }).fill("{}");
		await screen
			.getByRole("checkbox", { name: "Let this source alert this room with what it sends" })
			.check();
		await screen.getByRole("button", { name: "Add source" }).click();
		await page.getByRole("status").filter({ hasText: "Source added." }).waitFor();

		const [source] = (await home.call("events.sources.list", { target })).sources as {
			sourceId: string;
		}[];
		if (!source) throw new Error("No source was created");
		const setupCard = screen.locator('[data-slot="source-setup"]');
		const hookUrl = (await setupCard.locator("code").first().textContent()) ?? "";
		const secret = (await setupCard.locator("code").nth(1).textContent()) ?? "";
		expect(hookUrl).toContain("/h/");
		await until(
			async () => ((await edge.hook(`hk_${source.sourceId.slice(4)}`))?.active ? true : undefined),
			20000,
		);

		const hookToken = hookUrl.split("/").at(-1);
		if (!hookToken) throw new Error(`Missing webhook token in ${hookUrl}`);
		await edge.deliver(
			home,
			{ token: hookToken, secret, provider: "sentry" },
			"Checkout latency rising",
			"checkout-latency",
			2,
		);
		await until(async () => {
			const [listed] = (await home.call("events.sources.list", { target })).sources as {
				health: { received24h?: number };
			}[];
			return listed?.health.received24h === 1 ? true : undefined;
		});
		await screen.getByRole("button", { name: "Test sentry" }).click();
		await screen.locator('[data-slot="source-checks"]').filter({ hasText: "Delivery" }).waitFor();
		await screen
			.getByRole("row")
			.filter({ hasText: "sentry" })
			.getByRole("cell", { name: "1", exact: true })
			.waitFor();

		await screen.getByRole("button", { name: "Pause sentry" }).click();
		await page.getByRole("status").filter({ hasText: "Source paused." }).waitFor();
		const pausedList = (await home.call("events.sources.list", { target })).sources as {
			state: string;
		}[];
		expect(pausedList[0]).toMatchObject({
			state: "paused",
		});
		await screen.getByRole("button", { name: "Resume sentry" }).click();
		await page.getByRole("status").filter({ hasText: "Source resumed." }).waitFor();

		await screen.getByRole("button", { name: "Remove sentry" }).click();
		await page.getByRole("status").filter({ hasText: "Source removed." }).waitFor();
		await screen.getByText("No sources yet.").waitFor();
		await until(async () =>
			(await edge.hook(`hk_${source.sourceId.slice(4)}`))?.active ? undefined : true,
		);
	},
	{ timeout: 180000 },
);
