import { appendFileSync } from "node:fs";

const witness = process.env.HUDSON_HTTP_WITNESS;
if (!witness) throw new Error("Missing HTTP request witness");
globalThis.fetch = Object.assign(
	async () => {
		appendFileSync(witness, "request\n", { mode: 0o600 });
		throw new Error("HTTP disabled in subscription boundary scenario");
	},
	{ preconnect: () => {} },
);
