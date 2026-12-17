#!/usr/bin/env bun
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createRedactor } from "@hudson/telemetry/redact";
import { findScenario, openScenarioClient, scenarios } from "./scenarios.ts";
import {
	Bindings,
	connectRaw,
	encodeBody,
	FrameValidator,
	registerSecrets,
	replayTrace,
	type SessionTrace,
	scrubFrame,
	startInProcessDaemon,
	startRecordingProxy,
	TRACE_FORMAT,
} from "./session-trace.ts";

const HELP = `Record an SSP session trace from a real in-process Hudson daemon.

Usage:
  bun e2e/replay/record.ts --scenario <name> [--out <file>]
  bun e2e/replay/record.ts --all
  bun e2e/replay/record.ts --list

The recorder boots a fresh daemon in a temporary home, puts a Unix-socket proxy in
front of its owner or member socket, drives the named scenario through the proxy,
and captures every framed envelope in both directions with its timing. Frames are
validated against the SSP header union, the hello schemas and the per-method
params/result schemas in sspMethodTable. Envelope violations abort the recording,
and so does contract drift: a call the daemon answers successfully although the
method has no sspMethodTable contract, although its params fall outside that
contract, or with a result outside it. Calls the daemon refuses (unknown methods,
malformed params) are not drift. Replay applies the same check and fails on any
drift, so a trace can only be recorded once the daemon and its contracts agree.
Identifiers, UUIDs, the boot epoch, the
temporary home path, the socket token and time-like numbers are replaced by
numbered placeholders, and the result is scrubbed with the telemetry redactor
(createRedactor, with the daemon's tokens registered as secrets). Before writing,
the recorder replays the new trace against a second fresh daemon and refuses to
save it unless the responses match after normalisation.

Traces are written to e2e/replay/traces/<scenario>.json by default and replayed
by e2e/replay/replay.test.ts.

Scenarios:
${scenarios.map((scenario) => `  ${scenario.name.padEnd(24)} ${scenario.description}`).join("\n")}

Turning a diagnostic bundle into a regression trace:
  This is not possible today. A diagnostic bundle (packages/telemetry/src/bundle.ts)
  holds manifest.json, logs/*.jsonl and ring logs, crashes/, traces.jsonl,
  metrics.jsonl, audit/summary.json, config.json, doctor.json, versions.json and,
  with opt-in, the thread transcript. None of these contain SSP wire frames: the
  only per-call trace is the "ssp.call.failed" log event, which names a failing
  method but not its params, result or the frames around it. To use a bundle as
  a regression input, the daemon would need a bounded, redacted ring of framed
  envelopes per socket, exported as a bundle member (for example
  ssp/frames.jsonl) in this trace format: {dir, atMs, header, body?} with the
  same placeholder normalisation. Until then, read the failing method names from
  the bundle's logs, write a scenario in e2e/replay/scenarios.ts that reproduces
  the calls, and record it with this command.
`;

async function record(name: string, out: string | undefined): Promise<string> {
	const scenario = findScenario(name);
	if (!scenario)
		throw new Error(`Unknown scenario ${name}. Run with --list to see the available scenarios.`);
	const daemon = await startInProcessDaemon();
	const proxyDir = mkdtempSync(join(tmpdir(), "hh-replay-proxy-"));
	let trace: SessionTrace;
	try {
		const proxy = startRecordingProxy(daemon.socketPath(scenario.socket), proxyDir);
		const connection = await connectRaw(proxy.path);
		try {
			const client = await openScenarioClient(connection, daemon.tokenFor(scenario.socket));
			await scenario.run(client);
		} finally {
			connection.close();
			await new Promise((done) => setTimeout(done, 50));
			proxy.stop();
		}
		const redactor = createRedactor();
		await registerSecrets(redactor, [daemon.discovery.token, daemon.discovery.ownerToken]);
		const bindings = new Bindings(daemon.home, daemon.tokenFor(scenario.socket));
		const validator = new FrameValidator();
		const frames = proxy.frames.map((frame) => {
			if (frame.dir === "c2s") validator.client(frame.header);
			else validator.server(frame.header);
			const body = encodeBody(frame.body);
			return {
				dir: frame.dir,
				atMs: frame.atMs,
				header: scrubFrame(redactor, bindings, frame.header),
				...(body !== undefined ? { body } : {}),
			};
		});
		trace = {
			format: TRACE_FORMAT,
			scenario: scenario.name,
			description: scenario.description,
			socket: scenario.socket,
			frames,
		};
		const drift = validator.drift();
		if (drift.length > 0)
			throw new Error(
				`Scenario ${name} drifted from sspMethodTable; fix the contract or the handler before recording:\n  ${drift.join("\n  ")}`,
			);
		const serialised = JSON.stringify(trace);
		for (const secret of [daemon.discovery.token, daemon.discovery.ownerToken, daemon.home]) {
			if (serialised.includes(secret))
				throw new Error(`Trace for ${name} still contains a secret or the temporary home path`);
		}
		if (redactor.containsCredentialPattern(serialised))
			throw new Error(`Trace for ${name} still matches a credential pattern`);
	} finally {
		await daemon.stop();
		rmSync(proxyDir, { recursive: true, force: true });
	}
	const verifier = await startInProcessDaemon();
	try {
		const outcome = await replayTrace(trace, verifier);
		if (outcome.contractDrift.length > 0) {
			throw new Error(
				`Replaying ${name} drifted from sspMethodTable:\n  ${outcome.contractDrift.join("\n  ")}`,
			);
		}
		if (outcome.mismatch) {
			throw new Error(
				`The new trace for ${name} does not replay identically at frame ${outcome.mismatch.index}:\nexpected ${outcome.mismatch.expected.join("\n         ")}\nactual   ${outcome.mismatch.actual.join("\n         ")}\nExtend the normalisation in e2e/replay/session-trace.ts before saving it.`,
			);
		}
	} finally {
		await verifier.stop();
	}
	const target = resolve(out ?? join(import.meta.dir, "traces", `${name}.json`));
	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, `${JSON.stringify(trace, null, "\t")}\n`);
	return target;
}

const { values } = parseArgs({
	options: {
		scenario: { type: "string" },
		out: { type: "string" },
		all: { type: "boolean" },
		list: { type: "boolean" },
		help: { type: "boolean", short: "h" },
	},
});

if (values.help || (!values.scenario && !values.all && !values.list)) {
	console.log(HELP);
	process.exit(values.help ? 0 : 1);
}
if (values.list) {
	for (const scenario of scenarios) console.log(scenario.name);
	process.exit(0);
}
const names = values.all ? scenarios.map((scenario) => scenario.name) : [values.scenario as string];
for (const name of names) {
	const written = await record(name, values.all ? undefined : values.out);
	console.log(`recorded ${name} -> ${written}`);
}
process.exit(0);
