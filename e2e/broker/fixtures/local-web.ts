#!/usr/bin/env bun
import { runSupervisedBroker } from "../../../apps/cli/src/broker-process.ts";

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());
process.once("SIGINT", () => stop.abort());
process.exitCode = await runSupervisedBroker(stop.signal, {
	web: { allowLocalWeb: true },
	env: process.env,
	stdin: Bun.stdin.stream(),
	stdout: (chunk) => process.stdout.write(chunk),
	stderr: (chunk) => process.stderr.write(chunk),
});
