const SANDBOXED_CHECKOUT_MESSAGE = "Checkout is fenced for sandboxed external-team access.";
const sandboxedCheckoutGuards = new Set<(candidatePath: string) => boolean>();

export function registerSandboxedCheckoutGuard(
	guard: (candidatePath: string) => boolean,
): () => void {
	sandboxedCheckoutGuards.add(guard);
	return () => {
		sandboxedCheckoutGuards.delete(guard);
	};
}

export function assertNotSandboxedCheckout(cwd: string): void {
	for (const guard of sandboxedCheckoutGuards) {
		if (guard(cwd)) throw new Error(SANDBOXED_CHECKOUT_MESSAGE);
	}
}
