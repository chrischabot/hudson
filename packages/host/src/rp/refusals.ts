import { refuse, SUPERSEDED_RP } from "../superseded.ts";
import type { RpHandlers } from "./context.ts";

export const makeRefusalHandlers = (): RpHandlers =>
	Object.fromEntries(
		Object.entries(SUPERSEDED_RP).map(([method, refusal]) => [
			method,
			() => refuse(method, refusal),
		]),
	);
