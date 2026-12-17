import { refuse, SUPERSEDED_SSP } from "../superseded.ts";
import type { SspHandlers } from "./context.ts";

export const makeRefusalHandlers = (): SspHandlers => ({
	...Object.fromEntries(
		Object.entries(SUPERSEDED_SSP).map(([method, refusal]) => [
			method,
			() => refuse(method, refusal),
		]),
	),
});
