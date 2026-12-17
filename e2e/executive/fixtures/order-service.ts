import { Database } from "bun:sqlite";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

const [directory, ledger, mode] = process.argv.slice(2);
if (!directory || !ledger || !["hold", "recover"].includes(mode ?? ""))
	throw new Error("Order service requires an inbox and durable ledger");
const db = new Database(ledger);
db.exec(
	"PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS orders(id TEXT PRIMARY KEY, description TEXT NOT NULL, receipt TEXT NOT NULL)",
);
let raw: string | undefined;
while (raw === undefined) {
	raw = await readFile(join(directory, "order.json"), "utf8").catch(() => undefined);
	if (raw === undefined) await Bun.sleep(20);
}
const { id, description } = JSON.parse(raw);
if (typeof id !== "string" || typeof description !== "string") throw new Error("Invalid order");
const receipt = db.transaction(() => {
	db.query("INSERT INTO orders VALUES(?,?,?) ON CONFLICT(id) DO NOTHING").run(
		id,
		description,
		Bun.randomUUIDv7(),
	);
	const order = db
		.query<{ description: string; receipt: string }, [string]>(
			"SELECT description,receipt FROM orders WHERE id=?",
		)
		.get(id);
	if (order?.description !== description) throw new Error("Order key collision");
	return order.receipt;
})();
if (mode === "hold") {
	process.stdout.write("committed\n");
	await new Promise(() => {});
}
await writeFile(join(directory, "order-receipt.tmp"), `${receipt}\n`);
await rename(join(directory, "order-receipt.tmp"), join(directory, "order-receipt.txt"));
db.close();
