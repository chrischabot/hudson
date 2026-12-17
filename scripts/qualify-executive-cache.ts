import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { CacheProbeSample } from "@hudson/inference/cache-probe";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const usage =
	"bun scripts/qualify-executive-cache.ts --confirm-live --home PATH --profile PROFILE_ID --session SESSION_ID --model SLUG --max-requests N --max-seconds N --interval-seconds N --report PATH";
const { values } = parseArgs({
	options: {
		help: { type: "boolean" },
		"confirm-live": { type: "boolean" },
		home: { type: "string" },
		session: { type: "string" },
		profile: { type: "string" },
		model: { type: "string" },
		"max-requests": { type: "string" },
		"max-seconds": { type: "string" },
		"interval-seconds": { type: "string" },
		report: { type: "string" },
	},
});
async function run() {
	if (values.help) {
		console.log(usage);
		return;
	}
	const maxRequests = Number(values["max-requests"]),
		seconds = Number(values["max-seconds"]),
		interval = Number(values["interval-seconds"]);
	if (
		!values["confirm-live"] ||
		!values.home ||
		!values.report ||
		!values.model ||
		!values.session ||
		!values.profile ||
		![maxRequests, seconds, interval].every((n) => Number.isSafeInteger(n) && n >= 0) ||
		maxRequests < 16 ||
		maxRequests > 24 ||
		seconds < 1 ||
		seconds > 86400 ||
		interval >= seconds
	)
		throw new Error(usage);
	await Effect.runPromise(assertNoAmbientApiKey());
	const discovery = JSON.parse(await readFile(join(resolve(values.home), "daemon.json"), "utf8"));
	const call = openOwnerSocket(discovery, 130000);
	const profileId = values.profile,
		model = values.model;
	const output = resolve(values.report);
	const { probeId } = await call("inference.qualification.start", {
		profileId,
		model,
		sessionRef: values.session,
		maxRequests,
		maxSeconds: seconds,
		intervalSeconds: interval,
		confirmed: true,
	});
	const observations: CacheProbeSample[] = [];
	const report = { route: "siwc", profileId, model, observations };
	await writeFile(output, JSON.stringify(report), { mode: 0o600, flag: "wx" });
	while (true) {
		const result = await call("inference.qualification.step", {
			probeId,
			sequence: observations.length,
		});
		if (typeof result.waitUntil === "number") {
			await Bun.sleep(Math.max(0, result.waitUntil - Date.now()));
			continue;
		}
		if (result.done === true) {
			await writeFile(output, `${JSON.stringify({ ...report, ...result }, null, 2)}\n`);
			console.log(JSON.stringify(result));
			return;
		}
		observations.push(Schema.decodeUnknownSync(CacheProbeSample)(result.sample));
		await writeFile(output, `${JSON.stringify(report)}\n`);
	}
}
try {
	await run();
} catch (err) {
	console.error(
		err instanceof Error && err.message === usage
			? usage
			: "Qualification stopped. A scoped subscription and its authorizing daemon are required. Inspect the redacted report for completed observations.",
	);
	process.exitCode = 1;
}
