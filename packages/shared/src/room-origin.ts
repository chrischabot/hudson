import { Database } from "bun:sqlite";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { join } from "node:path";

export function roomOrigin(home: string, identity: readonly unknown[], replacePort?: number) {
	const id = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
	const path = join(home, "owner-room-origins.sqlite");
	const db = new Database(path, { create: true });
	try {
		chmodSync(path, 0o600);
		db.exec(
			"PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS room_origins(id TEXT PRIMARY KEY,port INTEGER NOT NULL UNIQUE,secret TEXT NOT NULL) STRICT",
		);
		const claim = db
			.transaction(() => {
				const previous = db
					.query<{ port: number; secret: string }, [string]>(
						"SELECT port,secret FROM room_origins WHERE id=?",
					)
					.get(id);
				if (previous && previous.port !== replacePort) return previous;
				let port: number;
				do {
					const reservation = Bun.listen({
						hostname: "127.0.0.1",
						port: 0,
						socket: {
							data(socket) {
								socket.end();
							},
						},
					});
					port = reservation.port;
					reservation.stop(true);
				} while (db.query("SELECT 1 FROM room_origins WHERE port=?").get(port));
				const secret = previous?.secret ?? randomBytes(32).toString("hex");
				db.query(
					"INSERT INTO room_origins VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET port=excluded.port",
				).run(id, port, secret);
				return { port, secret };
			})
			.immediate();
		const sign = (value: string) => createHmac("sha256", claim.secret).update(value).digest("hex");
		const ticket = (kind: string, lifetime: number, context: string) => {
			const body = `${Date.now() + lifetime}.${randomBytes(16).toString("hex")}`;
			return `${body}.${sign(JSON.stringify([kind, context, body]))}`;
		};
		const verify = (kind: string, value: string, context: string) => {
			const match = /^(\d{13,16})\.([0-9a-f]{32})\.([0-9a-f]{64})$/u.exec(value);
			if (!match) return false;
			const [, timestamp, nonce, signature] = match;
			if (timestamp === undefined || nonce === undefined || signature === undefined) return false;
			return (
				Number(timestamp) > Date.now() &&
				timingSafeEqual(
					Buffer.from(signature),
					Buffer.from(sign(JSON.stringify([kind, context, `${timestamp}.${nonce}`]))),
				)
			);
		};
		return { id, port: claim.port, ticket, verify, sign };
	} finally {
		db.close();
	}
}
