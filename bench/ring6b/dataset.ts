import type { TranscriptEntry } from "../../packages/client/src/index.ts";
export const w2History: TranscriptEntry[] = Array.from({ length: 50 }, (_, i) => ({
	entryId: i + 1,
	createdAt: i + 1,
	kind: i % 2 ? "assistant" : "user",
	text: `Settled row ${i + 1}`,
}));

export const w2Tokens = Array.from({ length: 200 }, (_, i) => (i === 0 ? "tok0" : ` tok${i}`));
