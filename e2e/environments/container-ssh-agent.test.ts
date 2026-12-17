import { expect, test } from "bun:test";
import { startHost } from "../executive/driver/host.ts";
import { startResponses } from "../executive/fixtures/responses.ts";
import { installDoubles } from "./doubles.ts";

const image = `registry.example/hudson-guest@sha256:${"a".repeat(64)}`;

test("SYS-30: a container asked for the owner's SSH agent gets it only through the dedicated forwarding path", async () => {
	await using clean = new AsyncDisposableStack();
	const doubles = await installDoubles(clean);
	const { endpoint } = startResponses(() => "Unused.");
	clean.defer(() => endpoint.stop(true));
	const parent = await startHost(endpoint.url.origin);
	clean.defer(parent.stop);

	const engineArgs = async (binary?: string) =>
		(await doubles.engineCalls(binary)).map((call) =>
			Array.isArray(call) ? call.map(String) : [],
		);
	const created = (call: readonly string[]) => call[0] === "create" || call[0] === "run";

	if (process.platform === "darwin") {
		const box = (await parent.call("container.create", {
			name: "agent",
			engine: "docker",
			image,
			options: { sshAgent: true },
		})) as { containerHostId: string; state: string };
		expect(box.state).toBe("running");
		const call = (await engineArgs()).find(created) ?? [];
		expect(call).toContain(
			"type=bind,source=/run/host-services/ssh-auth.sock,target=/run/forwarded-agent,readonly",
		);
		expect(call).toContain("SSH_AUTH_SOCK=/run/forwarded-agent");
		expect(call.filter((arg) => arg.includes("ssh-auth.sock"))).toHaveLength(1);
		await parent.call("container.destroy", { containerHostId: box.containerHostId });
	} else {
		await expect(
			parent.call("container.create", {
				name: "agent",
				engine: "docker",
				image,
				options: { sshAgent: true },
			}),
		).rejects.toThrow(/no SSH agent to forward/u);
		expect((await engineArgs()).filter(created)).toEqual([]);
	}

	const vm = (await parent.call("container.create", {
		name: "agentvm",
		engine: "apple",
		image,
		options: { sshAgent: true },
	})) as { containerHostId: string; state: string };
	expect(vm.state).toBe("running");
	const appleCall = (await engineArgs("container")).find(created) ?? [];
	expect(appleCall).toContain("--ssh");
	expect(appleCall.some((arg) => arg.includes("forwarded-agent"))).toBe(false);
	await parent.call("container.destroy", { containerHostId: vm.containerHostId });

	const plain = (await parent.call("container.create", {
		name: "noagent",
		engine: "docker",
		image,
	})) as { containerHostId: string };
	const plainCall = (await engineArgs()).filter(created).at(-1) ?? [];
	expect(plainCall.some((arg) => arg.includes("SSH_AUTH_SOCK"))).toBe(false);
	await parent.call("container.destroy", { containerHostId: plain.containerHostId });
}, 120000);
