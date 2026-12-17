import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDoubles } from "./doubles.ts";
import { refusal, startParent, stopTarget } from "./ssh-parent.ts";

const PASSWORD = "correct horse battery staple";
const FINGERPRINT = "SHA256:nThbg6kXUpJWGl7E1IGOCspRomTxdCARLviKw6E5SY8";

type Prompt = { promptId: string; host: string; kind: string; fingerprint: string | null };

const target = async (clean: AsyncDisposableStack) => {
	const home = await mkdtemp(join(tmpdir(), "hh-ssh-locked-"));
	clean.defer(async () => {
		stopTarget(home);
		await rm(home, { recursive: true, force: true });
	});
	return home;
};

const textUnder = (dir: string): string =>
	readdirSync(dir, { withFileTypes: true, recursive: true })
		.filter((entry) => entry.isFile())
		.map((entry) => {
			try {
				return readFileSync(join(entry.parentPath, entry.name), "latin1");
			} catch {
				return "";
			}
		})
		.join("\n");

test("UJ-03: an SSH host that asks for its host key and a password enrols when the owner answers, and is refused when the owner declines or answers wrong", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const parent = await startParent(clean);

	const owner = (answer: (prompt: Prompt) => string | null) => {
		let done = false;
		const answered: Prompt[] = [];
		const loop = (async () => {
			while (!done) {
				const { prompts } = (await parent.call("host.prompt.list", { waitMs: 1000 })) as {
					prompts: Prompt[];
				};
				for (const prompt of prompts) {
					answered.push(prompt);
					const reply = answer(prompt);
					await parent.call(
						"host.prompt.answer",
						reply === null
							? { promptId: prompt.promptId, decline: true }
							: { promptId: prompt.promptId, answer: reply },
					);
				}
			}
		})();
		return {
			answered,
			stop: async () => {
				done = true;
				await loop;
			},
		};
	};
	const add = async (alias: string, answer: (prompt: Prompt) => string | null) => {
		const answering = owner(answer);
		try {
			return await parent.call("host.add", { mode: "ssh", alias });
		} finally {
			await answering.stop();
		}
	};

	const home = await target(clean);
	await doubles.sshHost("locked-box", { home, password: PASSWORD, fingerprint: FINGERPRINT });
	const seen: Prompt[] = [];
	const added = await add("locked-box", (prompt) => {
		seen.push(prompt);
		return prompt.kind === "host_key" ? prompt.fingerprint : PASSWORD;
	});
	await parent.forgetMaster("locked-box");
	const targetId = JSON.parse(readFileSync(join(home, "identity.json"), "utf8")).hostId;
	expect(added).toMatchObject({
		name: "locked-box",
		mode: "ssh",
		hostId: targetId,
		state: "ready",
	});
	expect(seen.map((prompt) => [prompt.host, prompt.kind, prompt.fingerprint])).toEqual([
		["locked-box", "host_key", FINGERPRINT],
		["locked-box", "password", null],
	]);
	expect(await parent.call("host.detail", { host: "locked-box" })).toMatchObject({
		hostId: targetId,
		state: "ready",
	});
	expect((await parent.call("host.prompt.list", {})).prompts).toEqual([]);

	for (const [alias, answer] of [
		["declined-box", () => null],
		["mistyped-box", () => "hunter2"],
	] as const) {
		const locked = await target(clean);
		await doubles.sshHost(alias, { home: locked, password: PASSWORD });
		const refused = await refusal(add(alias, answer));
		expect(refused).toMatchObject({
			code: "not_authorised",
			details: { step: "probe", problem: "auth_failed" },
		});
		expect((await parent.call("host.list")).hosts).not.toContainEqual(
			expect.objectContaining({ name: alias }),
		);
	}
	const asked = await doubles.askpassPrompts();
	expect(asked.filter((line) => line.host === "declined-box")).toHaveLength(1);
	expect(asked.filter((line) => line.host === "mistyped-box")).toHaveLength(3);

	await expect(
		parent.call("host.prompt.answer", { promptId: "sshp_gone", answer: PASSWORD }),
	).rejects.toMatchObject({ code: "not_found" });
	expect(textUnder(parent.home)).not.toContain(PASSWORD);
	expect(textUnder(parent.home)).not.toContain("hunter2");
}, 180_000);
