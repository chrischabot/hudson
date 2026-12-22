import type { Transport } from "@modelcontextprotocol/client";
import { attachWireEnvelopeTap } from "./wire-envelope-tap.ts";

const isRow = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const asField = (value: unknown) => (isRow(value) ? value : {});

interface PrivateFields {
	readonly watch: (transport: Transport) => () => void;
	readonly mark: (id: string | number | undefined, fields: unknown) => unknown;
}

// external(@modelcontextprotocol/client): its form schema drops `writeOnly`, so the mark is read from the message as the server sent it.
export function privateFields(): PrivateFields {
	const marked = new Map<string, readonly string[]>();
	return {
		watch: (transport) =>
			attachWireEnvelopeTap(transport, {
				onIncoming: (message) => {
					if ("method" in message && "id" in message && message.method === "elicitation/create") {
						const schema = message.params?.requestedSchema;
						const properties = isRow(schema) ? schema.properties : undefined;
						const names = Object.entries(isRow(properties) ? properties : {})
							.filter(([, field]) => isRow(field) && field.writeOnly === true)
							.map(([name]) => name);
						if (names.length > 0) marked.set(String(message.id), names);
					}
					return undefined;
				},
			}),
		mark: (id, fields) => {
			const names = marked.get(String(id)) ?? [];
			marked.delete(String(id));
			if (!isRow(fields)) return fields;
			const again = names.map((name) => [name, { ...asField(fields[name]), writeOnly: true }]);
			return { ...fields, ...Object.fromEntries(again) };
		},
	};
}
