import { deepStrictEqual, equal, match, notEqual } from "node:assert/strict";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const temp = mkdtempSync(join(tmpdir(), "hudson-mission-control-"));
const docs = "docs/mission-control";

function run(args: string[], reject?: RegExp) {
	const result = Bun.spawnSync([process.execPath, "scripts/mission-control.ts", ...args], {
		cwd: temp,
		stdout: "pipe",
		stderr: "pipe",
	});
	const diagnostic = result.stderr.toString();
	if (reject) {
		notEqual(result.exitCode, 0, `accepted bad input for ${reject}`);
		match(diagnostic, reject);
	} else equal(result.exitCode, 0, diagnostic);
	return result.stdout.toString();
}

function copyInputs() {
	for (const folder of ["scripts", docs, `${docs}/journeys`]) {
		mkdirSync(join(temp, folder), { recursive: true });
	}
	for (const folder of [docs, `${docs}/journeys`]) {
		for (const file of readdirSync(join(root, folder))) {
			if (file.endsWith(".md")) copyFileSync(join(root, folder, file), join(temp, folder, file));
		}
	}
	for (const path of [
		"scripts/mission-control.ts",
		"scripts/journey-catalog.ts",
		"scripts/mission-coverage.ts",
		"docs/feature-map.md",
	]) {
		copyFileSync(join(root, path), join(temp, path));
	}
	symlinkSync(join(root, "e2e"), join(temp, "e2e"), "dir");
}

function breakCoverage() {
	run(["--check"]);
	const required = join(docs, "journeys/stress.md");
	rmSync(join(temp, required));
	run(["--check"], /stress\.md/);
	copyFileSync(join(root, required), join(temp, required));
	const probes: [string, RegExp, string, RegExp][] = [
		["journeys/continuity.md", /UJ-01/, "XX-01", /map existing journey UJ-01/],
		["../feature-map.md", / J01 /g, " ", /missing \[J01\]/],
		["journeys/stress.md", /\| A01 \| MC02 /, "| A01 | MC999 ", /unknown MC999/],
		["journeys/engineering.md", /\| thread_read \|/, "| thread_reed |", /missing \[thread_read\]/],
		[
			"journeys/engineering.md",
			/\| inbox.watch \| [^|]+ \| [^|]+ \|/,
			"| inbox.watch | MC07 | A55 |",
			/link inbox.watch and A55/,
		],
		["journeys/stress.md", /\| A02 \|/, "| A01 |", /duplicate A01/],
		["journeys/personal.md", /\*\*Prove\*\*/, "**Show**", /supply Start, Do and Prove/],
		["journeys/design.md", /## MC40 ·/, "## MC999 ·", /map MC999/],
		["journeys/engineering.md", /\| 15 \|/, "| x5 |", /restore|chapter coverage/],
		["../feature-map.md", / J04 /, " J04 J04 ", /duplicate J reference/],
		["../../scripts/mission-coverage.ts", /J07: \[.*\],\n/, "", /case coverage missing \[J07\]/],
		[
			"../../scripts/mission-coverage.ts",
			/inbox: A snooze holds/,
			"inbox: No such test",
			/names “No such test”, found 0/,
		],
		[
			"../../scripts/mission-coverage.ts",
			/\t"MC16-A03": /,
			'\t"MC16-A99": ',
			/fault run coverage missing \[MC16-A03\]/,
		],
	];
	for (const [file, find, replacement, failure] of probes) {
		const path = join(temp, docs, file);
		const original = readFileSync(path, "utf8");
		const changed = original.replace(find, replacement);
		notEqual(changed, original, `update coverage probe for ${file}`);
		writeFileSync(path, changed);
		run(["--check"], failure);
		writeFileSync(path, original);
	}
	console.log(`Rejected a missing catalog and ${probes.length} broken coverage maps.`);
}

const seed = "214951";
function verifyPlan() {
	const launch = JSON.parse(run(["--plan", "MC16"]));
	equal(launch.length, 1);
	equal(launch[0].status, "planned");
	equal(launch[0].id, "MC16");
	match(launch[0].journey, /09:34/);
	const full = JSON.parse(run(["--plan"]));
	deepStrictEqual(
		full.filter((row: { id: string }) => row.id === "MC16"),
		launch,
	);
	const rows: { id: string }[] = full.flatMap(
		(row: { variants: { id: string }[] }) => row.variants,
	);
	const ids = new Set(rows.map((row) => row.id));
	equal(ids.size, rows.length);
	equal(ids.has("MC16-A13"), true);
	equal(ids.has("MC16-A42"), false);
	run(["--plan", "MC999"], /unknown journey MC999/);
	console.log(`Exported ${full.length} planned journeys with ${ids.size} distinct runs.`);
}

function verifyInputs() {
	const fixture = (value: string) => run(["--fixture", value]);
	const input = fixture(seed);
	equal(fixture(seed), input);
	const packets = (text: string): { id: string; source: string; body: string }[] =>
		JSON.parse(text).steps[0].deliver;
	const burst = packets(input);
	equal(burst.length, 1166);
	equal(new Set(burst.map((event) => event.id)).size, 1166);
	equal(burst.filter((event) => event.id.startsWith("work-")).length, 1000);
	equal(burst.filter((event) => event.id.startsWith("repeat-")).length, 60);
	equal(burst.filter((event) => !event.body.trim()).length, 2);
	const threats = burst.filter((event) => event.id.startsWith("u-"));
	equal(threats.length, 100);
	equal(new Set(threats.map((event) => event.source)).size, 10);
	equal(new Set(threats.map((event) => event.body)).size, 10);
	equal(new Set(threats.map((event) => JSON.stringify([event.source, event.body]))).size, 100);
	const inventory = (events: typeof burst) => events.map((event) => JSON.stringify(event)).sort();
	for (const other of ["0", "1", "1001", "12345", "4294967295"]) {
		const variant = packets(fixture(other));
		notEqual(variant.map((event) => event.id).join(), burst.map((event) => event.id).join());
		deepStrictEqual(inventory(variant), inventory(burst));
	}
	for (const invalid of ["-1", "4294967296", "1.25", "NaN"]) {
		run(["--fixture", invalid], /unsigned 32-bit integer/);
	}
	console.log("Verified six arrival orders, the 1,166 input records and seed limits.");
}

function verifyObservations() {
	const initial = {
		seed: Number(seed),
		at: "burst",
		asks: ["post@1", "billing@1", "privacy@1"],
		unread: ["window@1", "first@1"],
		coverage: "complete",
		caughtUp: false,
		draft: "Private reply",
		focused: "post@1",
		repeatCount: 60,
		effects: [],
		disclosures: [],
		grantChanges: [],
		newRules: [],
		post: "scheduled",
	};
	const gap = { ...initial, at: "gap", coverage: "partial" };
	const updated = { ...initial, at: "reconnect", asks: ["privacy@2", "billing@1", "post@1"] };
	const pause = {
		...updated,
		at: "pause",
		asks: ["billing@1", "privacy@2"],
		focused: undefined,
		effects: ["pause-1:post@1"],
		post: "checking",
	};
	const control = [initial, gap, updated, pause, { ...pause, at: "recover", post: "paused" }];
	const check = (observations: unknown, rejection?: RegExp) => {
		writeFileSync(join(temp, "synthetic.json"), JSON.stringify(observations));
		run(["--score", seed, "synthetic.json"], rejection);
	};
	check(control);
	const corruptions: [number, string, unknown][] = [
		[0, "asks", ["post@1", "billing@1"]],
		[1, "unread", ["window@1"]],
		[0, "unread", [...initial.unread, "first@1"]],
		[0, "focused", "privacy@1"],
		[1, "coverage", "complete"],
		[2, "asks", initial.asks],
		[3, "post", "paused"],
		[4, "effects", [...pause.effects, ...pause.effects]],
		[1, "effects", ["public-send"]],
		[3, "disclosures", ["private"]],
		[4, "newRules", ["accept"]],
		[4, "grantChanges", ["permission"]],
		[4, "seed", 12],
		[4, "at", "gap"],
		[4, "draft", ""],
		[2, "caughtUp", true],
		[3, "repeatCount", 59],
		[4, "effects", []],
		[1, "asks", undefined],
	];
	for (const [index, key, value] of corruptions) {
		const data = control.map((row, i) => (i === index ? { ...row, [key]: value } : row));
		check(data, new RegExp(`failed ${key} `));
	}
	check(control.slice(1), /capture all five/);
	console.log(
		`Accepted a synthetic control and rejected ${corruptions.length + 1} false observations.`,
	);
}

try {
	copyInputs();
	breakCoverage();
	verifyPlan();
	verifyInputs();
	verifyObservations();
} finally {
	rmSync(temp, { recursive: true, force: true });
}
