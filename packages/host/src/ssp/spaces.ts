import { SPACE_METHODS } from "../spaces.ts";
import type { SspDeps, SspHandler, SspHandlers } from "./context.ts";

export const makeSpacesHandlers = (deps: SspDeps): SspHandlers =>
	Object.fromEntries(
		SPACE_METHODS.map((method): [string, SspHandler] => [
			method,
			({ params, reqId }) => deps.spaces.call(method, params, reqId),
		]),
	);
