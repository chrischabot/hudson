import { expect, test } from "bun:test";
import { openRoom, startDaemon } from "../settings/room.ts";

test(
	"The owner creates a Space from a template, reads and changes its rows, pins it and deletes it",
	async () => {
		await using stack = new AsyncDisposableStack();
		const daemon = await startDaemon(stack);
		const { page } = await openRoom(stack, daemon);
		await page.keyboard.press("ControlOrMeta+k");
		await page.getByRole("combobox", { name: "Search commands and threads" }).fill("Spaces");
		await page.getByRole("option", { name: "Interactive pages", exact: true }).click();
		const index = page.locator('[data-slot="spaces-index"]');
		await index.getByText("No Spaces yet.").waitFor();

		await index.getByRole("button", { name: "Create Space" }).click();
		await page
			.getByRole("alert")
			.filter({ hasText: "Give the Space a title and a short name." })
			.waitFor();
		await index.getByRole("textbox", { name: "Title" }).fill("Reading list");
		await index.getByRole("textbox", { name: "Short name for links" }).fill("reading-list");
		await index.getByRole("combobox", { name: "Start from" }).selectOption("tracker");
		await index.getByRole("button", { name: "Create Space" }).click();

		const board = page.locator('[data-slot="space-board"][data-space="reading-list"]');
		await board.waitFor();
		expect(await page.evaluate(() => location.pathname)).toBe("/spaces/reading-list");
		const { space } = await daemon.call("spaces.get", { slug: "reading-list" });
		expect(space).toMatchObject({ title: "Reading list", pinned: false });
		const [first] = space.tables as { name: string; rowCount: number }[];
		if (!first) throw new Error("The tracker template made no table");
		await board
			.getByRole("table", { name: new RegExp(`^${first.name} \\(`) })
			.or(board.getByText(`No rows in ${first.name}.`))
			.waitFor();

		const sql = board.getByRole("textbox", { name: "SQL" });
		await sql.fill(`SELECT count(*) AS n FROM "${first.name}"`);
		await board.getByRole("button", { name: "Run", exact: true }).click();
		await board
			.getByRole("table", { name: /^Result \(1 rows\)/u })
			.getByRole("cell", { name: String(first.rowCount) })
			.waitFor();

		const columns = (
			await daemon.call("spaces.query", {
				slug: "reading-list",
				sql: `SELECT name FROM pragma_table_info('${first.name}') WHERE pk = 0 AND dflt_value IS NULL`,
			})
		).rows as { name: string }[];
		const column = columns[0]?.name;
		if (!column) throw new Error("The tracker table has no required column");
		await sql.fill(`INSERT INTO "${first.name}" ("${column}") VALUES ('Middlemarch')`);
		await board.getByRole("button", { name: "Run", exact: true }).click();
		await board.getByText("1 rows changed.").waitFor();
		await board.getByRole("cell", { name: "Middlemarch" }).first().waitFor();
		const counted = await daemon.call("spaces.query", {
			slug: "reading-list",
			sql: `SELECT count(*) AS n FROM "${first.name}"`,
		});
		expect(counted.rows[0].n).toBe(first.rowCount + 1);

		await sql.fill("ATTACH DATABASE ':memory:' AS extra");
		await board.getByRole("button", { name: "Run", exact: true }).click();
		await page.getByRole("alert").waitFor();
		expect((await daemon.call("spaces.get", { slug: "reading-list" })).space.tables).toHaveLength(
			space.tables.length,
		);

		await board.getByRole("button", { name: "Pin" }).click();
		await page.getByRole("status").filter({ hasText: "Pinned." }).waitFor();
		expect((await daemon.call("spaces.get", { slug: "reading-list" })).space.pinned).toBe(true);

		let sawDialog = false;
		page.on("dialog", (dialog) => {
			sawDialog = true;
			void dialog.dismiss();
		});
		await board.getByRole("button", { name: "Delete Space" }).click();
		await board.getByRole("button", { name: "Cancel" }).click();
		expect((await daemon.call("spaces.list")).spaces).toHaveLength(1);
		await board.getByRole("button", { name: "Delete Space" }).click();
		await board.getByRole("button", { name: "Confirm delete Space" }).click();
		await index.getByText("No Spaces yet.").waitFor();
		expect(sawDialog).toBe(false);
		expect((await daemon.call("spaces.list")).spaces).toEqual([]);
	},
	{ timeout: 180000 },
);
