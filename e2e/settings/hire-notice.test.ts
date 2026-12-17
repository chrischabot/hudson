import { expect, test } from "bun:test";
import { executive } from "../executive/driver/executive.ts";
import { chromeRoom } from "../executive/driver/front-room.ts";
import { until } from "../executive/driver/host.ts";
import { installFront } from "../executive/driver/mission.ts";

test(
	"The owner sees the accountant's hire notice in settings and preauthorises from it",
	async () => {
		await using stack = new AsyncDisposableStack();
		const seatId = "st_01J9MANT000000000000000073";
		let hired = "";
		const { home } = await executive(stack, {
			script: (body) => {
				if (!JSON.stringify(body.input).includes("Hire an accountant")) return "NO_REPLY";
				for (const r of body.input as { output?: string; call_id?: string }[])
					if (r.call_id === "staff_hire" && r.output) hired = r.output;
				return hired
					? "The accountant is hired."
					: [{ name: "staff_hire", id: "staff_hire", args: { seatId, roleId: "accountant" } }];
			},
		});
		const thread = await installFront(home);
		await home.call("thread.submit", { thread, text: "Hire an accountant" });
		await until(async () => (hired ? true : undefined), 60000);
		expect(JSON.parse(hired)).toMatchObject({ state: "active" });
		const { notices } = (await home.call("preauth.hireNotices", {})) as {
			notices: {
				noticeId: string;
				projectId: string;
				staffId: string;
				roleId: string;
				authorised: boolean;
			}[];
		};
		expect(notices).toEqual([
			expect.objectContaining({ staffId: seatId, roleId: "accountant", authorised: false }),
		]);
		const [firstNotice] = notices;
		if (!firstNotice) throw new Error("Expected hire notice");

		const room = await chromeRoom(stack, home, thread);
		await room.page.locator("#sidebar-settings-trigger").click();
		await room.page
			.locator('[data-slot="settings-nav"]')
			.getByRole("button", { name: "Preauthorisations", exact: true })
			.click();
		const notice = room.page.locator(`[data-hire-notice="${firstNotice.noticeId}"]`);
		await notice
			.getByText("Pay matched supplier invoices within the agreed purchasing policy.", {
				exact: false,
			})
			.waitFor();
		await notice.getByRole("button", { name: "Preauthorise" }).click();
		await room.page.getByRole("status").filter({ hasText: "Hire notice preauthorised." }).waitFor();
		await notice.getByText("Preauthorised", { exact: true }).waitFor();
		const { preauths } = await home.call("preauth.list", {});
		expect(preauths).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					source: {
						kind: "hire_notice",
						projectId: firstNotice.projectId,
						staffId: seatId,
						noticeId: firstNotice.noticeId,
					},
				}),
			]),
		);
		await room.page
			.locator('[data-slot="host-screen"]')
			.getByText("Pay matched supplier invoices within the agreed purchasing policy.")
			.first()
			.waitFor();
	},
	{ timeout: 180000 },
);
