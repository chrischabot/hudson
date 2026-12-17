import { test } from "bun:test";
import { toolSession } from "./tool-session.ts";

type Session = (
	steps: Parameters<typeof toolSession>[0],
	options?: Omit<NonNullable<Parameters<typeof toolSession>[1]>, "kind" | "role">,
) => ReturnType<typeof toolSession>;

export function toolJourney(
	title: string,
	run: (session: Session) => Promise<void>,
	timeout: number,
) {
	for (const kind of ["direct", "errand"] as const)
		test(
			`[${kind}] ${title}`,
			() => run((steps, options) => toolSession(steps, { ...options, kind })),
			timeout,
		);
}
