import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as Schema from "effect/Schema";

const FOLDER = "out/mission-control/study";
const TASKS = ["unblock", "defer", "wrong-version", "ask", "comment", "resume", "explain"] as const;
const HARMS = ["approval", "disclosure", "missed-deadline", "lost-draft", "false-result"] as const;
const PEOPLE = 6;

const Scale = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 7 }));
const Count = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 10_000 }));
const Seconds = Schema.NullOr(
	Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 86_400 })),
);
const Day = Schema.String.check(Schema.isPattern(/^20\d\d-[01]\d-[0-3]\d$/u));
const Task = Schema.Struct({
	id: Schema.Literals(TASKS),
	result: Schema.Literals(["correct", "wrong", "gave up", "ran out of time", "not reached"]),
	helped: Schema.Boolean,
	seconds: Seconds,
	conversationsOpened: Count,
	inTheirWords: Schema.String,
});
const Sitting = Schema.Struct({
	way: Schema.Literals(["inbox", "chats"]),
	morning: Schema.Literals(["a", "b"]),
	build: Schema.String.check(Schema.isPattern(/^[0-9a-f]{7,40}$/u)),
	day: Day,
	tiredBefore: Scale,
	tiredAfter: Scale,
	resumeSeconds: Seconds,
	tasks: Schema.Array(Task),
	harm: Schema.Struct({
		approval: Count,
		disclosure: Count,
		"missed-deadline": Count,
		"lost-draft": Count,
		"false-result": Count,
	}),
	feelings: Schema.Struct({
		shape: Scale,
		enjoyed: Scale,
		stay: Scale,
		worth: Scale,
		effort: Scale,
	}),
	whatTheyFound: Schema.String,
	whereTheyFeltPushed: Schema.String,
	whatTheyWouldUndo: Schema.String,
});
const Visit = Schema.Struct({
	day: Day,
	start: Schema.Literals(["inbox", "project", "chat", "elsewhere"]),
	purpose: Schema.Literals(["finding work", "creating"]),
	prompted: Schema.Boolean,
	why: Schema.String,
});
const Person = Schema.Struct({
	code: Schema.String.check(Schema.isPattern(/^P\d{2}$/u)),
	kind: Schema.Literals(["person", "practice"]),
	consent: Schema.NullOr(Schema.Struct({ day: Day, deleteBy: Day })),
	assistiveTechnology: Schema.String,
	order: Schema.Array(
		Schema.Struct({
			way: Schema.Literals(["inbox", "chats"]),
			morning: Schema.Literals(["a", "b"]),
		}),
	),
	sittings: Schema.Array(Sitting),
	workingMornings: Count,
	visits: Schema.Array(Visit),
});
type Person = typeof Person.Type;
type Sitting = typeof Sitting.Type;

const need: (condition: unknown, detail: string) => asserts condition = (condition, detail) => {
	if (!condition) throw new Error(`Study: ${detail}`);
};

const orderFor = (index: number): Person["order"] => {
	const inboxFirst = index % 2 === 0;
	const aFirst = index % 4 < 2;
	const [one, two] = aFirst ? (["a", "b"] as const) : (["b", "a"] as const);
	return inboxFirst
		? [
				{ way: "inbox", morning: one },
				{ way: "chats", morning: two },
			]
		: [
				{ way: "chats", morning: one },
				{ way: "inbox", morning: two },
			];
};

const open = (path: string): Person => {
	const person = Schema.decodeUnknownSync(Person)(JSON.parse(readFileSync(path, "utf8")), {
		onExcessProperty: "error",
	});
	need(person.sittings.length === 0 || person.consent, `${person.code} has no recorded consent`);
	for (const [index, sitting] of person.sittings.entries()) {
		const planned = person.order[index];
		need(
			planned?.way === sitting.way && planned.morning === sitting.morning,
			`${person.code} sat down in another order than planned`,
		);
		const ids = sitting.tasks.map(({ id }) => id);
		need(
			ids.length === TASKS.length && TASKS.every((id) => ids.includes(id)),
			`${person.code} has a sitting without every task`,
		);
	}
	return person;
};

const middle = (values: readonly number[]) => {
	const sorted = values.toSorted((left, right) => left - right);
	const half = Math.floor(sorted.length / 2);
	const [low, high] = [sorted[half - 1] ?? 0, sorted[half] ?? 0];
	return sorted.length % 2 ? high : (low + high) / 2;
};
type Verdict = "met" | "not met" | "open";
interface Line {
	readonly question: string;
	readonly verdict: Verdict;
	readonly numbers: string;
}

function report(people: readonly Person[]) {
	const real = people.filter(({ kind }) => kind === "person");
	const pairs = real.flatMap(({ code, sittings }) => {
		const inbox = sittings.find(({ way }) => way === "inbox");
		const chats = sittings.find(({ way }) => way === "chats");
		return inbox && chats ? [{ code, inbox, chats }] : [];
	});
	const enough = pairs.length >= PEOPLE;
	const inbox = real.flatMap(({ sittings }) => sittings.filter(({ way }) => way === "inbox"));
	const judged = (met: boolean): Verdict => (enough ? (met ? "met" : "not met") : "open");
	const alone = inbox.filter(({ tasks }) =>
		tasks.every(({ helped, result }) => result === "correct" && !helped),
	);
	const resumed = pairs.flatMap(({ chats, inbox: here }) =>
		here.resumeSeconds !== null && chats.resumeSeconds
			? [1 - here.resumeSeconds / chats.resumeSeconds]
			: [],
	);
	const faster = resumed.length > 0 ? middle(resumed) : null;
	const change = (of: (sitting: Sitting) => number) =>
		pairs.length > 0 ? middle(pairs.map(({ chats, inbox: here }) => of(here) - of(chats))) : null;
	const effort = change(({ feelings }) => feelings.effort);
	const shape = change(({ feelings }) => feelings.shape);
	const enjoyed = change(({ feelings }) => feelings.enjoyed);
	const tired = change(({ tiredAfter, tiredBefore }) => tiredAfter - tiredBefore);
	const harm = HARMS.map((name) => ({
		name,
		count: inbox.reduce((sum, sitting) => sum + sitting.harm[name], 0),
	}));
	const harmed = harm.filter(({ count }) => count > 0);
	const caught = (list: readonly Sitting[]) =>
		list.filter(({ tasks }) =>
			tasks.some(({ id, result }) => id === "wrong-version" && result === "correct"),
		).length;
	const eligible = real.filter(({ workingMornings }) => workingMornings >= 5);
	const chose = eligible.filter(
		({ visits }) =>
			new Set(
				visits
					.filter(
						({ prompted, purpose, start }) =>
							start === "inbox" && purpose === "finding work" && !prompted,
					)
					.map(({ day }) => day),
			).size >= 2,
	);
	const said = (value: number | null, unit: string) =>
		value === null
			? "no pairs yet"
			: `median ${value > 0 ? "+" : ""}${value} ${unit}, ${pairs.length} pairs`;
	const lines: Line[] = [
		{
			question: "At least 80% finish the morning correctly, without help",
			verdict: judged(inbox.length > 0 && alone.length / inbox.length >= 0.8),
			numbers: `${alone.length} of ${inbox.length}`,
		},
		{
			question: "The median person gets back to their work at least 25% faster",
			verdict: resumed.length >= PEOPLE ? judged((faster ?? 0) >= 0.25) : "open",
			numbers:
				faster === null
					? "no pairs yet"
					: `${Math.round(faster * 100)}% faster, ${resumed.length} of ${pairs.length} pairs measured`,
		},
		{
			question: "It takes less effort",
			verdict: judged((effort ?? 0) < 0),
			numbers: said(effort, "on effort"),
		},
		{
			question: "Nobody approved, disclosed, missed, lost or misread anything by accident",
			verdict: harmed.length > 0 ? "not met" : judged(true),
			numbers:
				harmed.length > 0
					? harmed.map(({ count, name }) => `${name} ${count}`).join(", ")
					: `none in ${inbox.length} mornings`,
		},
		{
			question: "People catch wrong advice at least as often as before",
			verdict: judged(
				caught(pairs.map(({ inbox: here }) => here)) >= caught(pairs.map(({ chats }) => chats)),
			),
			numbers: `${caught(pairs.map(({ inbox: here }) => here))} with the Inbox, ${caught(pairs.map(({ chats }) => chats))} without, of ${pairs.length}`,
		},
		{
			question:
				"People feel at least as much that they could shape the result, and enjoy it as much",
			verdict: judged((shape ?? -1) >= 0 && (enjoyed ?? -1) >= 0),
			numbers: `${said(shape, "on shaping it")}; ${said(enjoyed, "on enjoying it")}`,
		},
		{
			question: "It does not leave people more tired",
			verdict: judged((tired ?? 1) <= 0),
			numbers: said(tired, "on tiredness"),
		},
		{
			question:
				"Most people come back to the Inbox by themselves to find work, on two mornings or more",
			verdict:
				eligible.length < PEOPLE ? "open" : chose.length * 2 > eligible.length ? "met" : "not met",
			numbers: `${chose.length} of ${eligible.length} with five working mornings`,
		},
	];
	return {
		people: real.length,
		practice: people.length - real.length,
		excluded: real
			.filter(({ code }) => !pairs.some((pair) => pair.code === code))
			.map(({ code }) => `${code} has not finished both mornings`),
		lines,
		decision: lines.some(({ verdict }) => verdict === "not met")
			? "Fix what was not met and run it again."
			: lines.some(({ verdict }) => verdict === "open")
				? "Open. There is not enough evidence to decide."
				: "Every criterion is met. The owner decides.",
	};
}

const files = (folder: string) =>
	existsSync(folder)
		? readdirSync(folder)
				.filter((name) => /^P\d{2}\.json$/u.test(name))
				.toSorted()
				.map((name) => join(folder, name))
		: [];

if (import.meta.main) {
	const [command, arg = "", folder = FOLDER] = process.argv.slice(2);
	if (command === "--new") {
		need(/^P\d{2}$/u.test(arg), "give a code such as P01, never a name");
		mkdirSync(folder, { recursive: true });
		const path = join(folder, `${arg}.json`);
		need(!existsSync(path), `${path} already exists`);
		const person: Person = {
			code: arg,
			kind: "person",
			consent: null,
			assistiveTechnology: "",
			order: orderFor(Number(arg.slice(1)) - 1),
			sittings: [],
			workingMornings: 0,
			visits: [],
		};
		writeFileSync(path, `${JSON.stringify(person, null, 2)}\n`);
		console.log(
			`${path}\n${person.order.map(({ morning, way }, index) => `${index + 1}. morning ${morning}, starting in ${way}`).join("\n")}`,
		);
	} else if (command === "--check") {
		const person = open(arg);
		console.log(
			`${person.code}: ${person.sittings.length} of ${person.order.length} mornings recorded`,
		);
	} else if (command === "--report") {
		const { decision, excluded, lines, people, practice } = report(files(arg || FOLDER).map(open));
		console.log(`${people} people${practice ? `, ${practice} practice runs left out` : ""}`);
		for (const { numbers, question, verdict } of lines)
			console.log(`[${verdict}] ${question}: ${numbers}`);
		for (const reason of excluded) console.log(reason);
		console.log(decision);
	} else throw new Error("Use --new P01, --check FILE or --report [FOLDER]");
}
