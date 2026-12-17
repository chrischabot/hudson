export const roomSecrets =
	(deps: {
		readonly call: (
			method: string,
			params: Record<string, unknown>,
			requestId?: string,
		) => Promise<Record<string, unknown>>;
		readonly json: (value: unknown, status?: number) => Response;
	}) =>
	async (req: Request): Promise<Response> => {
		const body = await req.json().catch(() => null);
		if (typeof body?.name !== "string" || typeof body.value !== "string") return deps.json({}, 400);
		const saved = await deps
			.call("capability.secret.set", { name: body.name, value: body.value }, crypto.randomUUID())
			.catch(() => null);
		return saved && typeof saved.handle === "string"
			? deps.json({ handle: saved.handle })
			: deps.json({ error: "The host could not save this secret." }, 502);
	};
