export class Refused extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.code = code;
	}
}

export const refusal = (error: unknown): string | undefined =>
	error instanceof Refused ? error.message : undefined;
