import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openOwnerSocket } from "@hudson/client/owner-socket";
import { assertNoAmbientApiKey } from "@hudson/inference/types";
import { canonicalJson, sha256Hex } from "@hudson/protocol/canonical";
import {
	EvaluationModel,
	EvaluationSample,
	evaluationCases,
	evaluationVersion,
} from "@hudson/protocol/executive-evals";
import { InferenceProfileId, SessionId } from "@hudson/protocol/ids";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { blindedSamples, scoreEvaluations } from "../bench/executive-evals/score.ts";

const { values: o } = parseArgs({
	options: {
		help: { type: "boolean" },
		manifest: { type: "boolean" },
		"confirm-live": { type: "boolean" },
		home: { type: "string" },
		profile: { type: "string" },
		session: { type: "string" },
		model: { type: "string" },
		"max-requests": { type: "string" },
		"max-seconds": { type: "string" },
		out: { type: "string" },
		score: { type: "string", multiple: true },
		ratings: { type: "string" },
		adjudications: { type: "string" },
	},
});
const json = async (file: string): Promise<unknown> => JSON.parse(await readFile(file, "utf8"));
async function main() {
	if (o.help) {
		console.log(
			"Use --manifest offline. For one subscription model specify --confirm-live --home PATH --profile ID --session ID --model SLUG --max-requests 1..24 --max-seconds 1..3600 --out NEW_DIRECTORY. Score offline with --score REPORT (repeat per family) --ratings FILE --adjudications FILE.",
		);
		return;
	}
	await Effect.runPromise(assertNoAmbientApiKey());
	if (Number(!!o.manifest) + Number(!!o.score) + Number(!!o["confirm-live"]) !== 1)
		throw new Error("Choose exactly one evaluation mode.");
	if (o.manifest) {
		console.log(JSON.stringify({ version: evaluationVersion, cases: evaluationCases }, null, 2));
		return;
	}
	const Report = Schema.Struct({
		version: Schema.Literal(evaluationVersion),
		route: Schema.Literal("siwc"),
		model: EvaluationModel,
		expected: Schema.Literal(24),
		completed: Schema.Int,
		digest: Schema.String,
		samples: Schema.Array(EvaluationSample),
	});
	if (o.score && o.ratings && o.adjudications) {
		const samples = (
			await Promise.all(
				o.score.map(async (path) => {
					const { digest, ...data } = Schema.decodeUnknownSync(Report)(await json(path), {
						onExcessProperty: "error",
					});
					if (
						sha256Hex(canonicalJson(data)) !== digest ||
						data.completed !== data.samples.length ||
						data.samples.some((s) => s.model !== data.model)
					)
						throw new Error("Invalid observation report");
					return data.samples;
				}),
			)
		).flat();
		const result = scoreEvaluations(samples, await json(o.ratings), await json(o.adjudications));
		console.log(JSON.stringify(result, null, 2));
		if (!result.passed) process.exitCode = 1;
		return;
	}
	const maxRequests = Number(o["max-requests"]),
		maxSeconds = Number(o["max-seconds"]);
	if (
		!o["confirm-live"] ||
		!o.home ||
		!o.out ||
		!Number.isSafeInteger(maxRequests) ||
		maxRequests < 1 ||
		maxRequests > 24 ||
		!Number.isSafeInteger(maxSeconds) ||
		maxSeconds < 1 ||
		maxSeconds > 3600
	)
		throw new Error("Explicit subscription scope and budget required.");
	const model = Schema.decodeUnknownSync(EvaluationModel)(o.model),
		profileId = Schema.decodeUnknownSync(InferenceProfileId)(o.profile),
		sessionRef = Schema.decodeUnknownSync(SessionId)(o.session);
	const dir = resolve(o.out);
	await mkdir(dir, { mode: 0o700, recursive: true });
	const discovery = Schema.decodeUnknownSync(
		Schema.Struct({ ownerSock: Schema.String, ownerToken: Schema.String }),
	)(await json(join(resolve(o.home), "daemon.json")));
	const call = openOwnerSocket(discovery, 125000);
	const samples: Array<typeof EvaluationSample.Type> = [];
	const previous = await readFile(join(dir, "report.json"), "utf8").catch(
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return undefined;
			throw error;
		},
	);
	if (previous) {
		const { digest, ...saved } = Schema.decodeUnknownSync(Report)(JSON.parse(previous), {
			onExcessProperty: "error",
		});
		if (
			saved.model !== model ||
			digest !== sha256Hex(canonicalJson(saved)) ||
			saved.samples.some((s) => s.model !== model) ||
			saved.completed !== saved.samples.length
		)
			throw new Error("Existing evaluation report differs from this candidate.");
		samples.push(...saved.samples);
	}
	const persist = async () => {
		const metadata = {
			version: evaluationVersion,
			route: "siwc",
			model,
			expected: 24,
			completed: samples.length,
			samples,
		};
		for (const [name, doc] of [
			["report", { ...metadata, digest: sha256Hex(canonicalJson(metadata)) }],
			["blinded", blindedSamples(samples)],
		] as const) {
			const path = join(dir, `${name}.json`);
			await writeFile(`${path}.tmp`, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });
			await rename(`${path}.tmp`, path);
		}
	};
	const missing = [1, 2]
		.flatMap((repetition) =>
			evaluationCases
				.filter(
					(c) =>
						!samples.some(
							(s) =>
								s.caseId === c.id && s.repetition === repetition && s.disposition !== "unavailable",
						),
				)
				.map((c) => ({ caseId: c.id, repetition })),
		)
		.slice(0, maxRequests);
	if (!missing.length) return;
	await persist();
	const { run } = await call("inference.evaluation.start", {
		profileId,
		sessionRef,
		model,
		maxRequests: missing.length,
		maxSeconds,
		confirmed: true,
	});
	for (const [sequence, slot] of missing.entries()) {
		const result = await call("inference.evaluation.step", { run, sequence, ...slot });
		const sample = Schema.decodeUnknownSync(EvaluationSample)(result.sample);
		if (
			sample.caseId !== slot.caseId ||
			sample.repetition !== slot.repetition ||
			sample.model !== model
		)
			throw new Error("Mismatched sample.");
		const prior = samples.findIndex(
			(s) => s.caseId === slot.caseId && s.repetition === slot.repetition,
		);
		if (prior === -1) samples.push(sample);
		else samples[prior] = sample;
		await persist();
	}
	console.log(`Subscription observations saved: ${samples.length}/24`);
}
try {
	await main();
} catch {
	console.error(
		"Evaluation stopped. Check the scoped subscription, budget, or rating files. Completed samples are preserved.",
	);
	process.exitCode = 1;
}
