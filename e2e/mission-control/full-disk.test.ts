import { expect, test } from "bun:test";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { onDisk, smallDisk } from "./disk.ts";
import { startMachines } from "./machines.ts";
import { PROJECTS, startMorning } from "./morning.ts";
import { buildDashboard, studio as dashboardTeam, FIRST } from "./studio.ts";

test.if(process.platform === "darwin")(
	"MC05 MC11 A28 on a full disk unsent words are never called saved, stay on screen, and are saved once there is room",
	async () => {
		await using clean = new AsyncDisposableStack();
		const { disk, fill, free } = smallDisk(clean);
		const morning = await onDisk(disk, () => startMorning(clean));
		const { host } = morning;
		const itemId = `decision:${PROJECTS.finance.id}/quiet`;
		await morning.ask("finance", "quiet", "Can we move Finance today?", ["Wait", "Move"], {
			card: { title: "Finance quiet day" },
		});
		const held = async () =>
			((await host.call("inbox.get", { itemId })) as { draft: { text: string } | null }).draft
				?.text;
		const { page } = await chromeRoom(clean, host, PROJECTS.finance.manager);
		const at = new URL(`/needs-you?item=${encodeURIComponent(itemId)}`, page.url()).href;
		await page.goto(at);
		await page.getByRole("button", { name: /^Reply to your product manager/u }).click();
		const reply = page.getByRole("textbox", { name: "Reply to your product manager" });
		const safe = page.getByText("Only you can see this until you send it.");
		await reply.fill("Ask Priya");
		await until(async () => ((await held()) === "Ask Priya" ? true : undefined));

		await page.evaluate(() => {
			Storage.prototype.setItem = () => {
				throw new DOMException("No room", "QuotaExceededError");
			};
		});
		fill();
		await reply.fill("Ask Priya before anything moves");
		await page.getByText("Not saved yet. Keep this window open.").waitFor();
		expect(await reply.inputValue()).toBe("Ask Priya before anything moves");
		expect(await held()).toBe("Ask Priya");

		free();
		await safe.waitFor({ timeout: 40_000 });
		expect(await held()).toBe("Ask Priya before anything moves");
		await host.crash();
		await host.restart();
		expect(await held()).toBe("Ask Priya before anything moves");
	},
	150_000,
);

test.if(process.platform === "darwin")(
	"MC29 A33 a page made on the laptop waits while the disk of its project’s computer is full, and arrives whole once there is room",
	async () => {
		await using clean = new AsyncDisposableStack();
		const { disk, fill, free } = smallDisk(clean);
		let built = false;
		const publish = Promise.withResolvers<void>();
		const attempts: number[] = [];
		clean.defer(() => publish.resolve());
		const { reply } = dashboardTeam({
			before: { ...FIRST, plan: 150_000 },
			revised: FIRST,
			results: [],
			onBuild: () => {
				built = true;
				return publish.promise;
			},
			onPublish: (attempt) => attempts.push(attempt),
		});
		const machines = await startMachines(clean, reply, undefined, disk);
		const { homes, laptop, shows, studio } = machines;
		const page = buildDashboard({ host: studio, homes }, "fieldnotes", laptop.hostId);
		const working = await until(async () => {
			if (!built) return undefined;
			const { items } = await machines.inbox(laptop, "in_progress");
			return items[0];
		}, 60_000);
		fill();
		publish.resolve();
		await Bun.sleep(8_000);
		expect(attempts).toEqual([0]);
		expect((await machines.inbox(laptop, "closed")).items).toEqual([]);
		expect((await machines.inbox(laptop, "in_progress")).items.map((item) => item.itemId)).toEqual([
			working.itemId,
		]);

		free();
		const { digest, source } = await page;
		expect(await shows(laptop, working.itemId, "closed")).toMatchObject({ status: "Finished" });
		const { artifact, data } = (await studio.call("artifact.open", {
			source,
			digest,
		})) as unknown as { artifact: { bytes: number }; data: string };
		expect(attempts.length).toBeGreaterThan(1);
		expect(artifact.bytes).toBeGreaterThan(150_000);
		expect(
			new Bun.CryptoHasher("sha256").update(Buffer.from(data, "base64url")).digest("hex"),
		).toBe(digest);
	},
	200_000,
);
