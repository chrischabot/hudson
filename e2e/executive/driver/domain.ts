import { expect } from "bun:test";
import type { Domains } from "@hudson/protocol/executive-connectors";
import { domainService } from "../fixtures/domain-service.ts";
import { direct } from "./direct.ts";
import { chromeRoom, recordControlReceipt } from "./front-room.ts";
import { until } from "./host.ts";
import { installFront, opsThreadId } from "./mission.ts";
export const personal = `acct_${"c".repeat(26)}`;
export async function domainJourney(
	stack: AsyncDisposableStack,
	domains: (keyof typeof Domains)[],
	scope = personal,
	edge?: Parameters<typeof direct>[1],
	script?: Parameters<typeof direct>[3],
	families?: readonly string[],
	hostCount = 1,
) {
	const service = domainService(stack),
		base = await direct(stack, edge, scope, script, families, hostCount);
	const d = { ...base };
	const front = await installFront(d.home, scope);
	await service.configure(d.home.home, scope, domains);
	let production = false;

	const labels = new Map<string, string>();
	const confirm = async (text: string) => {
		await using roomStack = new AsyncDisposableStack();
		const frontRoom = await chromeRoom(roomStack, d.home, front);
		const reply = frontRoom.page.waitForResponse(
			(r) =>
				r.url().endsWith("/room/submit") &&
				r.request().method() === "POST" &&
				r.request().postDataJSON()?.content?.[0]?.text === text,
		);
		await frontRoom.send(text);
		const response = await reply;
		if (!response.ok()) throw new Error(`Home refused ${text.split(" ")[0]} ${response.status()}`);
		const receipt = await response.json();
		if (receipt.control) await recordControlReceipt(frontRoom.page, response);
		return receipt as Record<string, unknown>;
	};
	const control = (op: string, args: Record<string, unknown>) =>
		confirm(`/${op} ${JSON.stringify(args)}`);
	const tool = async (op: string, args: Record<string, unknown>, role: "ops" | "front" = "ops") => {
		await using roomStack = new AsyncDisposableStack();
		const room = await chromeRoom(roomStack, d.home, role === "ops" ? opsThreadId : front);
		return await base.supervised(op, args, role, room.send);
	};
	const ownerSurfaces = async () => {
		production = true;
		d.open = async (_durationMs, brief) =>
			String(
				(await confirm(`/direct ${brief ?? "Perform the owner's requested connector actions."}`))
					.run,
			);
		d.approve = (effectKey, action, expiresMs = Date.now() + 120000) =>
			control("effect_authorize", {
				thread: opsThreadId,
				generation: 1,
				effectKey,
				action,
				expiresMs,
			});
		d.step = (run, effectKey, action) => tool("fast_path", { run, effectKey, action });
		d.call = (op, args, token, id) =>
			["domain_watch", "signal_profile", "domain_reject", "lecture_revoke"].includes(op)
				? control(op, args)
				: base.call(op, args, token, id);
	};
	const clock = Date.now();
	const profile = async (source: string, audience: string[]) =>
		d.call("signal_profile", {
			source,
			ingress: "schedule",
			audience,
			quietThrough: 1,
			digestThrough: 3,
			digestAnchorMs: clock,
			cadenceMs: 60000,
			reason: "Review the current offer before taking action.",
			options: ["Review terms", "Keep watching"],
			recommendation: "Review terms",
		});
	const watch = async (
		source: string,
		domain: keyof typeof Domains,
		presentation: string,
		opts: Record<string, unknown> = {},
		audience = ["owner"],
	) => {
		await profile(source, audience);
		return d.call("domain_watch", {
			source,
			read: { domain, limit: 16 },
			firstMs: clock,
			intervalMs: 60000,
			filters: [],
			severity: 4,
			presentation,
			...opts,
		});
	};
	const notices = async () =>
		(await d.call("room_state", {})).notices as { id: string; body: Record<string, unknown> }[];
	const notice = (text: string) =>
		until(async () => {
			const found = (await notices()).find((n) => JSON.stringify(n.body).includes(text));
			if (found) return found;
			const { occurrences } = await d.call("signal_ledger", {});
			if (
				(occurrences as { tier: number; notice: string | null }[]).some(
					(o) => o.tier === 3 && !o.notice,
				)
			)
				await d.home.advance(60001);
			return undefined;
		});
	const prep = async (
		domain: keyof typeof Domains,
		operation: string,
		target: string,
		body = "",
		recipients: string[] = [],
	) =>
		(production ? tool : d.call)("connector_prepare", {
			domain,
			operation,
			target,
			body,
			recipients,
		});
	const action = async (...args: Parameters<typeof prep>) => {
		const result = await prep(...args);
		expect(result.state).toBe("prepared");
		return result.action as Record<string, unknown>;
	};
	const read = (domain: keyof typeof Domains, query = "") =>
		production
			? tool("connector_read", { domain, query, limit: 8 }).then((findings) => ({
					records: findings,
				}))
			: d.call("connector_read", { domain, query, limit: 8 });
	const row = (
		id: string,
		title: string,
		attributes: Record<string, string | boolean | number>,
		revision = "v1",
	) => ({ id, title, attributes, revision, evidence: `record/${id}/${revision}` });
	const card = async (
		effectKey: string,
		action: Record<string, unknown>,
		question: string,
		expiresMs = Date.now() + 120000,
		thread = opsThreadId,
	) => {
		if (production) {
			await tool("decision_propose", { heldEffectKey: effectKey }, "front");
			const connector = action.connector as { operation: string; target: string };
			labels.set(question, `Approve ${connector.operation} for ${connector.target}?`);
			return;
		}
		await d.call("decision_open", {
			decisionId: effectKey,
			foldKey: effectKey,
			question,
			authority: "owner",
			options: ["Decline", "Approve"],
			approval: {
				option: "Approve",
				terms: { thread, generation: 1, effectKey, action, expiresMs },
			},
		});
	};
	const click = async (question: string) => {
		question = labels.get(question) ?? question;
		const b = await chromeRoom(stack, d.home, front);
		const confirmation = b.page.waitForResponse(
			(res) => res.url().endsWith("/room/submit") && res.request().method() === "POST",
		);
		await b.page
			.locator("section[data-decision-view]")
			.filter({ has: b.page.getByRole("heading", { name: question, exact: true }) })
			.getByRole("button", { name: "Approve", exact: true })
			.click();
		const reply = await confirmation;
		expect(reply.ok()).toBe(true);
		expect(await reply.json()).toMatchObject({ kind: "answered" });
		await b.page.getByText("Answer received.", { exact: true }).waitFor();
		await until(async () =>
			((await d.call("room_state", {})).cards as { question: string }[]).every(
				(c) => c.question !== question,
			)
				? true
				: undefined,
		);
	};
	return {
		ownerSurfaces,
		tool,
		confirm,
		control,
		profile,
		card,
		click,
		service,
		d,
		front,
		clock,
		watch,
		notices,
		notice,
		prep,
		action,
		read,
		row,
		scope,
	};
}
