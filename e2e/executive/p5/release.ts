import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Hex } from "@hudson/protocol/canonical";

import { buildNativeCandidate } from "./native-release.ts";
import { planRelease, releaseJourneys } from "./release-cases.ts";

const matrix = planRelease();
const native = process.platform === "darwin";
const iosTarget = native ? "bound-simulator" : "non-macos";
if (!native || !process.env.HUDSON_IOS_DEVICE_CLI || !process.env.HUDSON_IOS_DEVICE_ID)
	throw new Error(
		"Release blocked: macOS requires a bound iOS Simulator and the native Drawer-and-reopen receipt.",
	);
const root = new URL("../../../", import.meta.url).pathname;
const evidence = await mkdtemp(join(tmpdir(), "hudson-frontstage-release-"));
console.log(evidence);
interface ReleaseCase {
	id: string;
	name: string;
	passed: boolean;
	case: string;
	file: string;
	observations: number;
	ownerReceipts: number;
	bindings: { subject: string; digest: string; admission?: string }[];
	receipt: string;
	receiptDigest: string | null;
	browserRequirement: string | null;
	surfaces: string[];
	daemonProcesses: number;
	traceDigest: string;
	outputDigest: string;
}
const results: ReleaseCase[] = [];
async function git(...args: string[]) {
	const proc = Bun.spawn(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
	const [status, value] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
	if (status !== 0) throw new Error("Could not identify release source tree.");
	return value.trimEnd();
}
async function source() {
	const parent = await git("rev-parse", "HEAD");
	const changes = await git("status", "--porcelain");
	const stagedOnly = !changes.split("\n").some((line) => line && line[1] !== " ");
	return {
		commit: changes ? null : parent,
		baseCommit: parent,
		tree: stagedOnly ? await git("write-tree") : null,
	};
}
const candidate = await source();
if (!candidate.tree) throw new Error("Stage the complete release candidate before verification.");
const iosCandidate = await buildNativeCandidate(root, evidence, process.env.HUDSON_IOS_DEVICE_ID);
async function verifyCase({ id, name, file, pattern, receipt, browser }: (typeof matrix)[number]) {
	const dir = join(evidence, name);
	await mkdir(dir, { mode: 0o700 });
	const p = Bun.spawn([process.execPath, "test", "--test-name-pattern", pattern, file], {
		cwd: root,
		env: {
			HOME: process.env.HOME,
			PATH: process.env.PATH,
			TMPDIR: process.env.TMPDIR,
			LANG: "en_US.UTF-8",
			HUDSON_EXECUTIVE_TRACE_DIR: dir,
			...(id === "J20" && process.env.HUDSON_IOS_DEVICE_CLI
				? {
						HUDSON_IOS_DEVICE_CLI: process.env.HUDSON_IOS_DEVICE_CLI,
						HUDSON_IOS_BUNDLE_DIGEST: iosCandidate.digest,
					}
				: {}),
			...(process.env.HUDSON_ELECTRON_EXECUTABLE
				? { HUDSON_ELECTRON_EXECUTABLE: process.env.HUDSON_ELECTRON_EXECUTABLE }
				: {}),
		},
		stdout: "pipe",
		stderr: "pipe",
		stdin: "ignore",
	});
	const [out, err, code] = await Promise.all([
		new Response(p.stdout).text(),
		new Response(p.stderr).text(),
		p.exited,
	]);
	const log = out + err;
	await writeFile(join(dir, "case.log"), log, { mode: 0o600 });
	const events = await readFile(join(dir, "events.jsonl"), "utf8").catch(() => "");
	const trace = events
		.split("\n")
		.filter(Boolean)
		.map((s) => JSON.parse(s));
	const observed = trace.filter(
		(e) =>
			e.event === "browser.projection" &&
			(e.origin === "127.0.0.1" || /^r-[0-9a-f]{48}\.rooms\.hudson\.test$/u.test(e.origin)),
	);
	const admissions = trace.filter(
		(e) =>
			e.event === "browser.receipt" &&
			typeof e.subject === "string" &&
			e.subject.length > 0 &&
			(e.origin === "127.0.0.1" || /^r-[0-9a-f]{48}\.rooms\.hudson\.test$/u.test(e.origin)) &&
			/^[0-9a-f]{64}$/u.test(e.digest) &&
			(browser === "visible"
				? typeof e.assertion === "string" &&
					e.assertion.trim() &&
					trace.some(
						(row) =>
							row.event === "browser.subject" &&
							row.origin === e.origin &&
							row.subject === e.subject &&
							row.digest === e.digest,
					)
				: typeof e.requestId === "string" &&
					e.requestId.length > 0 &&
					/^[0-9a-f]{64}$/u.test(e.submissionDigest) &&
					trace.some(
						(row) =>
							row.event === "browser.submission" &&
							row.requestId === e.requestId &&
							row.wireDigest === e.wireDigest &&
							row.thread === e.thread &&
							row.origin === e.origin &&
							(typeof e.revision === "number"
								? row.displayed.some(
										(item: { id: string; version: number }) =>
											item.id === e.subject && item.version === e.revision,
									)
								: e.subject.startsWith(`${row.thread}/`)),
					)),
	);
	const joined =
		browser === "dispatch"
			? admissions.flatMap((admission) => {
					const home = trace.find(
						(row) =>
							row.event === "hudson.home.receipt" &&
							row.op === "mission_dispatch" &&
							row.status === "applied" &&
							row.submissionDigest === admission.submissionDigest &&
							row.thread === admission.thread &&
							typeof row.subject === "string",
					);
					if (!home) return [];
					const display = trace.find(
						(row) =>
							row.event === "browser.receipt" &&
							row.assertion &&
							row.subject.startsWith(`${home.subject}/`) &&
							trace.some(
								(projection) =>
									projection.event === "browser.subject" &&
									projection.subject === row.subject &&
									projection.digest === row.digest &&
									projection.origin === row.origin,
							),
					);
					return display
						? [{ ...admission, subject: display.subject, digest: display.digest }]
						: [];
				})
			: admissions;

	const outcomes =
		browser !== "submission"
			? joined
			: joined.flatMap((admission) => {
					if (receipt === "decision_answer" && admission.outcome !== "answered") return [];
					if (
						["effect_authorize", "investigator_status", "guest_tracker"].includes(receipt) &&
						admission.outcome !== receipt
					)
						return [];
					if (admission.revision && admission.outcome === "answered") return [admission];
					const outcome = trace.find(
						(row) =>
							row.submissionDigest === admission.submissionDigest &&
							row.thread === admission.thread &&
							((row.event === "room.settled" &&
								row.requestId === admission.requestId &&
								row.subject === admission.subject &&
								row.outcome === "done") ||
								(row.event === "hudson.home.receipt" &&
									row.status === "applied" &&
									row.requestId === `${admission.requestId}/objective` &&
									row.op === admission.outcome)),
					);
					return outcome ? [{ ...admission, digest: outcome.digest }] : [];
				});

	const owners = [
		...new Map(
			outcomes.map((row) => [[row.subject, row.submissionDigest, row.digest].join("/"), row]),
		).values(),
	];
	let receiptDigest =
		trace.findLast(
			(e) =>
				(e.event === "ssp.response" ||
					e.event === "cli.response" ||
					(e.event === "hudson.home.receipt" && ["applied", "needs_owner"].includes(e.status))) &&
				(e.op ?? e.method) === receipt &&
				/^[0-9a-f]{64}$/u.test(e.digest),
		)?.digest ?? null;
	if (receipt === "ops-checkpoint") {
		const data = await readFile(join(dir, "wire-prefixes.json"), "utf8").catch(() => "");
		if (data) {
			const proof = JSON.parse(data);
			if (
				proof.kind === "ops" &&
				proof.hard === 100000 &&
				Array.isArray(proof.prefixes) &&
				proof.prefixes.length === 3 &&
				new Set(proof.prefixes).size === 1 &&
				typeof proof.prefixes[0] === "string" &&
				proof.prefixes[0].includes("<hudson_checkpoint")
			)
				receiptDigest = sha256Hex(data);
		}
	}
	const nativeReceipt = trace.some(
		(e) =>
			e.event === "surface.native" &&
			e.application === "com.hudson.app" &&
			e.stage === "native-winner" &&
			e.decision === "release" &&
			e.answer === "Approve" &&
			e.bundleDigest === iosCandidate.digest,
	);
	const surfaces = new Set<string>(observed.map((e) => e.surface ?? "web"));
	if (nativeReceipt) surfaces.add("native-ios");
	const passed =
		code === 0 &&
		/^\s*1 pass\s*$/m.test(log) &&
		/^\s*0 fail\s*$/m.test(log) &&
		!!receiptDigest &&
		(!browser || owners.length > 0) &&
		(name !== "J20" ||
			(trace.some((e) => e.event === "surface.desktop" && e.stage === "preload-ipc") &&
				trace.some(
					(e) => e.event === "control.route" && e.path.endsWith("/decisions") && e.status === 200,
				) &&
				trace.some(
					(e) => e.event === "control.route" && e.path === "/ch/bnd_slack_room" && e.status === 200,
				) &&
				["web", "desktop", "mobile"].every((s) => surfaces.has(s)) &&
				(!native || nativeReceipt)));
	results.push({
		id,
		passed,
		name,
		case: pattern,
		receipt,
		receiptDigest,
		browserRequirement: browser ?? null,
		ownerReceipts: owners.length,
		bindings: owners.map((row) => ({
			subject: row.subject,
			digest: row.digest,
			...(row.submissionDigest ? { admission: row.submissionDigest } : {}),
		})),
		file,
		observations: observed.length,
		surfaces: [...surfaces],
		daemonProcesses: trace.filter((e) => e.event === "daemon.start").length,
		traceDigest: sha256Hex(events),
		outputDigest: sha256Hex(log),
	});
	console.log(name, passed ? "pass" : "FAIL");
}
const queue = matrix.values();
async function verifyNextCases() {
	for (const entry of queue) await verifyCase(entry);
}
await Promise.all([verifyNextCases(), verifyNextCases()]);
if (JSON.stringify(candidate) !== JSON.stringify(await source()))
	throw new Error("Release sources changed during verification.");
const journeys = Array.from({ length: 29 }, (_, index) => {
	const id = `J${String(index).padStart(2, "0")}`,
		required = matrix
			.filter((entry) => entry.id === id)
			.flatMap((entry) => results.filter((result) => result.name === entry.name));
	const declared = releaseJourneys[id];
	return {
		id,
		passed:
			!!declared?.length && required.length === declared.length && required.every((c) => c.passed),
		ownerEvidence: required
			.filter((c) => c.browserRequirement && c.ownerReceipts > 0)
			.map((c) => c.name),
		cases: required,
	};
});
await writeFile(
	join(evidence, "release.json"),
	`${JSON.stringify(
		{
			...candidate,
			runtime: process.version,
			bun: Bun.version,
			platform: process.platform,
			iosTarget,
			iosCandidate,
			arch: process.arch,
			results: journeys,
		},
		null,
		2,
	)}\n`,
	{ mode: 0o600 },
);
if (journeys.some((r) => !r.passed)) process.exitCode = 1;
