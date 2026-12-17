import type { AccountId } from "@hudson/protocol/ids";
import { type ContactCard, cardText, contactKey, readCard } from "@hudson/protocol/shared-review";
import type { SharedMe } from "@hudson/protocol/ssp/shared";
import type { SqliteSyncTx } from "@hudson/store/sqlite";
import * as Effect from "effect/Effect";
import { asRecord, mapStoreErr } from "../call-support.ts";
import { HostCallError } from "../errors.ts";
import type { HostIdentityRecord } from "../identity.ts";
import { type HostStoreWorkerService, kvPrefixBounds } from "../store.ts";

const ME = "shared_me";
const CONTACT = "shared_contact:";

export const rowsUnder = <A>(store: HostStoreWorkerService, prefix: string) =>
	store
		.read((tx) =>
			tx
				.all<{ value_json: string }>(
					"SELECT value_json FROM kv WHERE key>=? AND key<? ORDER BY key",
					...kvPrefixBounds(prefix),
				)
				.map((row) => JSON.parse(row.value_json) as A),
		)
		.pipe(Effect.mapError(mapStoreErr));
export const forget = (tx: SqliteSyncTx, key: string) => tx.run("DELETE FROM kv WHERE key=?", key);

export type SharedPeople = ReturnType<typeof makeSharedPeople>;

export function makeSharedPeople(deps: {
	readonly identity: HostIdentityRecord;
	readonly store: HostStoreWorkerService;
	readonly accountId: Effect.Effect<AccountId | null, HostCallError>;
}) {
	const { accountId, identity, store } = deps;
	const key = contactKey({ sig: identity.signingPublicJwk });
	const contacts = rowsUnder<ContactCard>(store, CONTACT);
	const profile = store.getKv(ME).pipe(
		Effect.mapError(mapStoreErr),
		Effect.map(asRecord),
		Effect.map(({ address, name }) => ({
			name: typeof name === "string" ? name : "",
			address: typeof address === "string" ? address : "",
		})),
	);
	const card = Effect.gen(function* () {
		const { address, name } = yield* profile;
		const account = yield* accountId;
		return name === "" || account === null
			? null
			: cardText(
					{
						accountId: account,
						hostId: identity.hostId,
						name,
						address,
						sig: identity.signingPublicJwk,
						kx: identity.kxPublicJwk,
					},
					identity.signEs256,
				);
	});
	const keep = (contact: ContactCard) =>
		store.setKv(`${CONTACT}${contactKey(contact)}`, contact).pipe(Effect.mapError(mapStoreErr));
	const me = (gate: Pick<SharedMe, "enabled" | "invites">) =>
		Effect.gen(function* () {
			return {
				...gate,
				...(yield* profile),
				card: gate.enabled ? yield* card : null,
				people: (yield* contacts)
					.map((contact) => ({
						key: contactKey(contact),
						name: contact.name,
						address: contact.address,
					}))
					.sort((a, b) => a.name.localeCompare(b.name) || (a.key < b.key ? -1 : 1)),
			};
		});
	return {
		key,
		card,
		profile,
		me,
		keep,
		introduce: (name: string, address: string) =>
			store.setKv(ME, { name, address }).pipe(Effect.mapError(mapStoreErr)),
		meet: (text: string) =>
			Effect.gen(function* () {
				const contact = readCard(text);
				if (!contact)
					return yield* new HostCallError({
						code: "invalid",
						message: "That isn’t a complete card. Ask them to copy it again.",
					});
				if (contactKey(contact) === key)
					return yield* new HostCallError({ code: "invalid", message: "That’s your own card." });
				yield* keep(contact);
			}),
		forget: (contact: string) =>
			store
				.write((tx) => void forget(tx, `${CONTACT}${contact}`))
				.pipe(Effect.mapError(mapStoreErr)),
		cards: (keys: readonly string[]) =>
			Effect.gen(function* () {
				const known = new Map((yield* contacts).map((contact) => [contactKey(contact), contact]));
				const found = [...new Set(keys)].flatMap((wanted) => {
					const contact = known.get(wanted);
					return contact ? [{ key: wanted, card: contact }] : [];
				});
				if (found.length !== new Set(keys).size)
					return yield* new HostCallError({
						code: "invalid",
						message: "Someone you chose is no longer in your people.",
					});
				return found;
			}),
	};
}
