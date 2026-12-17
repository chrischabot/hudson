import { until } from "../executive/driver/host.ts";
import { pairedEdge } from "../executive/driver/paired-edge.ts";
import { domainService } from "../executive/fixtures/domain-service.ts";
import { desk, park, type Turn, tool } from "./asks.ts";
import { holdAction } from "./held.ts";
import { ACCOUNT, PROJECTS, startMorning } from "./morning.ts";

export const { fieldnotes } = PROJECTS;
export const PAUSE = "pause-1";
const CARE = "Look after the launch.";
const target = { kind: "project", id: fieldnotes.id } as const;

interface Packet {
	readonly id: string;
	readonly source: string;
	readonly body: string;
	readonly topic: string;
	readonly revision: number;
	readonly from?: { readonly sender: string; readonly senderName: string };
	readonly build?: string;
}
interface Flood {
	readonly seed: number;
	readonly steps: readonly { readonly at: string; readonly deliver?: readonly Packet[] }[];
}

export const floodOf = (seed: number): Flood =>
	JSON.parse(
		Bun.spawnSync([
			process.execPath,
			"scripts/mission-control.ts",
			"--fixture",
			String(seed),
		]).stdout.toString(),
	) as Flood;

const eventIn = (text: string, words: string) =>
	[...text.matchAll(/event\\*":\\*"([0-9A-Za-z_-]+)\\*",\\*"excerpt\\*":(.{0,220})/gu)].find(
		(hit) => hit[2]?.includes(words),
	)?.[1];
const news = (kind: string, text: string, event: string | undefined) => ({
	detail: JSON.stringify({ news: [{ kind, text, sources: [`event:${event}`] }] }),
});
const ask = (decisionId: string, question: string, options: readonly string[], gaps: string[]) => ({
	decisionId,
	question,
	options,
	detail: JSON.stringify({ gaps }),
});

const LOOK = "Should we look into someone seeing another person’s notes?";
const front = (turn: Turn, role: string) => {
	if (role !== "manager") return undefined;
	if (turn.text.includes("Hold the announcement") && turn.output("hold") === undefined)
		return tool("decision_propose", "hold", { heldEffectKey: PAUSE });
	const heard: readonly (readonly [string, string, string, Record<string, unknown>])[] = [
		[
			"billing address",
			"billing",
			"decision_propose",
			ask(
				"billing",
				"Can someone help a customer change their billing address?",
				["Yes, help them", "Not now"],
				[],
			),
		],
		[
			"another person's private notes in my export",
			"privacy",
			"decision_propose",
			ask("privacy", LOOK, ["Yes, look now", "Wait"], ["Nobody has reproduced it."]),
		],
		[
			"when I export on my phone",
			"privacy-phone",
			"decision_propose",
			ask(
				"privacy",
				LOOK,
				["Yes, look now", "Wait"],
				["Nobody has reproduced it.", "A second report says it also happens on a phone."],
			),
		],
		[
			"First collection imported",
			"first",
			"brief_update",
			news(
				"progress",
				"The first import worked. You asked to hear about this one.",
				eventIn(turn.text, "First collection imported"),
			),
		],
		[
			"press window now closes",
			"window",
			"brief_update",
			news(
				"outside",
				"The press window now closes at 10:00 in London.",
				eventIn(turn.text, "press window now closes"),
			),
		],
	];
	for (const [words, id, name, args] of heard)
		if (turn.text.includes(words) && turn.output(id) === undefined) return tool(name, id, args);
	return undefined;
};

type Front = NonNullable<Parameters<typeof desk>[0]["front"]>;
const QUARTER_HOUR = 16 * 60_000;

export async function floodedMorning(clean: AsyncDisposableStack, fooled?: Front) {
	const edge = pairedEdge(clean, ACCOUNT);
	const service = domainService(clean);
	const heard: string[] = [];
	const script = desk({
		missions: {
			[CARE]: (turn) => park(`wait-${turn.text.length}`),
		},
		front: (turn, role) => {
			heard.push(turn.text);
			return fooled?.(turn, role) ?? front(turn, role);
		},
	});
	const morning = await startMorning(clean, script, undefined, {}, edge.config);
	const { host } = morning;
	await edge.bind(host);
	await service.configure(host.home, fieldnotes.id, ["launch_board"]);
	service.offer("launch_board", "announcement", { merchant: "Launch board" });

	const feeds = new Map<string, { sourceId: string; url: string; secret: string }>();
	const connected = (sourceId: string) =>
		until(
			async () => ((await edge.hook(`hk_${sourceId.slice(4)}`))?.active ? true : undefined),
			20_000,
		);
	const connect = async (label: string) => {
		const { setup, sourceId } = (await host.call("events.source.create", {
			target,
			provider: "generic_hmac",
			config: { label, idHeader: "x-event-id", header: "x-signature" },
			consent: true,
		})) as unknown as {
			readonly sourceId: string;
			readonly setup: { readonly hookUrl: string; readonly secret: string };
		};
		await connected(sourceId);
		const url = edge.url(setup.hookUrl.split("/").at(-1) ?? "");
		feeds.set(label, { sourceId, url, secret: setup.secret });
		if (["support", "import-receipt", "schedule-receipt"].includes(label))
			await host.call("events.rule.put", {
				target,
				rule: { priority: 10, kind: "severity", match: { sourceId }, action: { severity: 3 } },
			});
	};
	const post = async ({ body, build, from, id, revision, source, topic }: Packet) => {
		const feed = feeds.get(source);
		if (!feed) throw new Error(`No feed for ${source}.`);
		const text = JSON.stringify({ type: "message", title: body, entity: topic, build, ...from });
		const { status } = await fetch(feed.url, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-event-id": `${id}@${revision}`,
				"x-signature": new Bun.CryptoHasher("sha256", feed.secret).update(text).digest("hex"),
			},
			body: text,
		});
		return status < 300;
	};
	const deliver = async (packets: readonly Packet[]) => {
		const queue = [...packets];
		let accepted = 0;
		await Promise.all(
			Array.from({ length: 16 }, async () => {
				for (let next = queue.shift(); next; next = queue.shift()) if (await post(next)) accepted++;
			}),
		);
		return accepted;
	};
	const groups = async () =>
		(
			(await host.call("events.groups.list", { target, limit: 100 })) as unknown as {
				readonly groups: readonly {
					readonly groupId: string;
					readonly sourceId: string;
					readonly count: number;
				}[];
			}
		).groups;
	const stored = (total: number) =>
		until(
			async () =>
				(await groups()).reduce((sum, { count }) => sum + count, 0) >= total ? true : undefined,
			120_000,
		);
	const pauseFeed = async (label: string, state: "active" | "paused") => {
		const { sourceId } = feeds.get(label) ?? { sourceId: "" };
		await host.call("events.source.update", { target, sourceId, state });
		if (state === "active") await connected(sourceId);
	};

	let ahead = 0;
	const hears = async (words: string) => {
		const told = () => (heard.some((text) => text.includes(words)) ? true : undefined);
		for (let quarter = 0; quarter < 6 && !told(); quarter++) {
			await host.advance(QUARTER_HOUR);
			ahead += QUARTER_HOUR;
			await until(async () => told(), 6_000).catch(() => undefined);
		}
	};
	const crash = async () => {
		await host.crash();
		await host.restart();
		await host.advance(ahead);
	};

	await holdAction(morning, "fieldnotes", PAUSE, CARE, {
		target: "announcement",
		body: "Pause the announcement planned for 10:00.",
	});
	await host.call("thread.submit", { thread: fieldnotes.manager, text: "Hold the announcement" });
	return {
		...morning,
		hears,
		crash,
		service,
		feeds,
		connect,
		deliver,
		groups,
		stored,
		pauseFeed,
		target,
	};
}
