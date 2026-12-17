import { randomUUID } from "node:crypto";
import type { LivePacket, SharedAct, SharedOption } from "@hudson/protocol/shared-ops";
import type { InboxItem } from "@hudson/protocol/ssp/inbox";
import type { Following, SharedMe } from "@hudson/protocol/ssp/shared";
import { startHost, until } from "../executive/driver/host.ts";
import type { startResponses } from "../executive/fixtures/responses.ts";
import type { Machine } from "./machines.ts";
import { PROFILE, startMorning } from "./morning.ts";
import { startRelay } from "./relay.ts";

const letters = "defghjk";
const TEAM = ["Meher", "Paloma", "Ruben", "Theo"] as const;
export type Name = (typeof TEAM)[number];

export const anchorOn = (label: string, target: string) => ({
	label,
	target,
	quote: label,
	x: 5_000,
	y: 5_000,
	route: "",
	viewport: "desktop" as const,
});

export async function startGuest(
	clean: AsyncDisposableStack,
	origin: string,
	relay: string,
	name: string,
	index: number,
) {
	const host = await startHost(origin, undefined, undefined, false, { relay });
	clean.defer(() => host.stop());
	const accountId = `acct_${(letters[index] ?? "z").repeat(26)}`;
	await host.call("mission.network.configure", {
		projectId: accountId,
		profileId: PROFILE,
		homeHostId: host.hostId,
		peers: [],
	});
	await host.call("account.op", {
		op: "setup",
		args: {
			accountId,
			profileId: PROFILE,
			chiefThreadId: `thr_${String(index + 1).padStart(26, "0")}`,
			ownerName: name,
			timezone: "Europe/London",
		},
	});
	return host;
}

export async function startShared(
	clean: AsyncDisposableStack,
	script: Parameters<typeof startResponses>[0],
	invited: readonly Name[] = ["Meher", "Paloma", "Ruben"],
) {
	const relay = startRelay(clean);
	const morning = await startMorning(clean, script, { relay: relay.url });
	const owner = morning.host;
	const { origin } = morning.model.endpoint.url;
	const introduce = async (host: Machine, name: string) =>
		(await host.call("shared.introduce", {
			name,
			address: `${name.toLowerCase()}@example.test`,
		})) as unknown as SharedMe;
	const guests = {} as Record<Name, Machine>;
	await Promise.all(
		TEAM.map(async (name, index) => {
			guests[name] = await startGuest(clean, origin, relay.url, name, index);
		}),
	);
	const mine = await introduce(owner, "Alex");
	const keys = {} as Record<Name, string>;
	for (const name of TEAM) {
		const { card } = await introduce(guests[name], name);
		if (!invited.includes(name)) continue;
		const { people } = (await owner.call("shared.meet", { card })) as unknown as SharedMe;
		keys[name] = people.find((person) => person.name === name)?.key ?? "";
	}
	const follow = async (host: Machine, review: string, scope?: string, after?: number) =>
		(await host.call("shared.follow", {
			review,
			...(scope ? { scope } : {}),
			...(after === undefined ? {} : { after }),
		})) as unknown as Following;
	const list = async (host: Machine, tab: InboxItem["tab"] = "needs_you") =>
		(
			(await host.call("inbox.list", { tab })) as unknown as {
				readonly items: readonly InboxItem[];
			}
		).items;
	const asked = (host: Machine, review: string, tab?: InboxItem["tab"]) =>
		until(
			async () => (await list(host, tab)).find((item) => item.itemId === `shared-in:${review}`),
			25_000,
		);
	const start = async (
		page: { readonly source: string; readonly digest: string },
		people: readonly Name[],
		extra: { readonly question?: string; readonly options?: readonly SharedOption[] } = {},
	) => {
		const { review } = (await owner.call("shared.start", {
			scope: page.source,
			digest: page.digest,
			question: extra.question ?? "Does anything look off?",
			options: extra.options ?? [],
			people: people.map((name) => keys[name]),
		})) as { readonly review: string };
		return review;
	};
	const act = (host: Machine, request: SharedAct, scope?: string) =>
		host.call("shared.act", {
			review: request.review,
			request,
			...(scope ? { scope } : {}),
		}) as Promise<unknown> as Promise<{ readonly state: "sent" | "waiting" }>;
	const write = (host: Machine, review: string, packet: LivePacket, scope?: string) =>
		host.call("shared.live", { review, packet, ...(scope ? { scope } : {}) });
	const joined = async (host: Machine, review: string) => {
		await asked(host, review);
		return until(async () => {
			const followed = await follow(host, review);
			return followed.state === "ready" && followed.view ? followed.view : undefined;
		});
	};
	return {
		...morning,
		relay,
		owner,
		guests,
		keys,
		ownerKey: mine.card,
		follow,
		list,
		asked,
		start,
		act,
		write,
		joined,
	};
}

export const pen = (digest: string, generation: number) => {
	const draft = randomUUID();
	const writer = Date.now();
	let seq = 0;
	return {
		draft,
		says: (text: string, extra: Partial<LivePacket> = {}): LivePacket => ({
			generation,
			draft,
			writer,
			seq: ++seq,
			state: "writing",
			text,
			caret: text.length,
			anchor: anchorOn("Marketing", "#marketing"),
			answers: null,
			digest,
			...extra,
		}),
	};
};
