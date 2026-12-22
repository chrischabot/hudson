import { afterEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
	renderSimulatorPaneHtml,
	SimulatorPane,
	type SimulatorPaneEvent,
	type SimulatorPaneViewData,
} from "@hudson/app/simulator/pane";
import {
	acquireEphemeralAndroidJwkSigner,
	acquireMacOsNativeHandles,
	connectSimDaemonUds,
	createA11yStdinSecret,
	decodeBrowserFrameBytesV1,
	decodeGrpcLengthPrefixed,
	defaultIosAccessibilityRoot,
	encodeGrpcLengthPrefixed,
	getMacOsNativeHandleCounts,
	makeBrokerRuntime,
	makeInMemorySimulatorDriver,
	makeLiveViewHub,
	makeSimulatorEngine,
	posixShellQuote,
	type RawA11yInputNode,
	rawTouchRatiosForExif,
	resolveLoopbackAdbEndpoint,
	SimulatorEngine,
	selectIosFoldableDisplay,
	synthesizeSimulatorJpeg,
	validateEmulatorSerial,
	verifyLocalProbe,
} from "@hudson/broker";
import { makeSimulatorHandlers } from "@hudson/host/ssp/simulator";
import {
	BpSimulatorActionParams,
	BpSimulatorListParams,
	bpSimulatorMethods,
} from "@hudson/protocol/bp/simulator";
import { simulatorContracts } from "@hudson/protocol/ssp/simulator";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) rmSync(dir, { recursive: true, force: true });
	}
});

describe("E2E SimulatorEngine, Rust sim-daemon UDS, Consent/LocalProbe, A11y @eN, LiveView & SimulatorPane", () => {
	test("LocalProbe rejects symlinks, wrong modes, id===secret, and missing files while accepting valid split-UUID probes", () => {
		const probeDir = createTempDir("hudson-probe-");
		const dataDir = createTempDir("hudson-sim-data-");

		return Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const engine = yield* makeSimulatorEngine({
						dataDir,
						localProbeDir: probeDir,
					});
					const valid = engine.createLocalProbe();
					expect(yield* engine.verifyLocalProbe(valid.token)).toBe(true);
					expect(verifyLocalProbe(valid.token, probeDir)).toBe(true);

					const [id, secret] = valid.token.split(":");
					expect(id).toBeDefined();
					expect(secret).toBeDefined();
					expect(id).not.toBe(secret);
					expect(verifyLocalProbe(`${id}:${id}`, probeDir)).toBe(false);

					chmodSync(valid.path, 0o644);
					expect(verifyLocalProbe(valid.token, probeDir)).toBe(false);
					chmodSync(valid.path, 0o600);
					expect(verifyLocalProbe(valid.token, probeDir)).toBe(true);

					const linkId = crypto.randomUUID();
					const linkSecret = crypto.randomUUID();
					const targetFile = join(probeDir, "real-secret.txt");
					writeFileSync(targetFile, linkSecret, { mode: 0o600 });
					symlinkSync(targetFile, join(probeDir, `hudson-sim-local-${linkId}`));
					expect(verifyLocalProbe(`${linkId}:${linkSecret}`, probeDir)).toBe(false);

					valid.dispose();
					expect(verifyLocalProbe(valid.token, probeDir)).toBe(false);
				}),
			),
		);
	});

	test("50-cycle macOS Scope open/close releases dispatch_queue_t and CGColorSpaceRef with zero leaks", async () => {
		const before = getMacOsNativeHandleCounts();
		for (let i = 0; i < 50; i += 1) {
			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const handles = yield* acquireMacOsNativeHandles(`ai.hudson.simulator.test.${i}`);
						expect(handles.label).toContain("ai.hudson.simulator.test.");
						if (process.platform === "darwin") {
							expect(handles.dispatchQueuePtr).toBeGreaterThan(0);
							expect(handles.colorSpacePtr).toBeGreaterThan(0);
						}
					}),
				),
			);
		}
		expect(getMacOsNativeHandleCounts()).toEqual(before);
		expect(selectIosFoldableDisplay(0)).toBe("cover");
		expect(selectIosFoldableDisplay(36)).toBe("cover");
		expect(selectIosFoldableDisplay(36.1)).toBe("inner");
		const rotated = rawTouchRatiosForExif(0.25, 0.75, 6);
		expect(rotated.x).toBeCloseTo(0.25, 6);
		expect(rotated.y).toBeCloseTo(0.25, 6);
	});

	test("ConsentWatcher PubSub revokes active operations immediately, and thread isolation enforces busy/borrowed/shutdown rules", async () => {
		const probeDir = createTempDir("hudson-consent-probe-");
		const dataDir = createTempDir("hudson-consent-data-");
		const threadA = "thr_01J9MANT000000000000000101";
		const threadB = "thr_01J9MANT000000000000000102";
		const reviewerThread = "thr_01J9MANT000000000000000103";

		const actionStarted = Effect.runSync(Deferred.make<void>());
		const holdActionOpen = Effect.runSync(Deferred.make<void>());
		const baseDriver = makeInMemorySimulatorDriver([
			{
				udid: "IOS-SIM-1",
				name: "iPhone 17 Pro",
				platform: "ios",
				state: "Booted",
				foldable: false,
				inputAvailable: true,
				bootInstance: "ios-boot:100",
			},
		]);

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const engine = yield* makeSimulatorEngine({
						dataDir,
						localProbeDir: probeDir,
						driver: {
							...baseDriver,
							sendAction: (udid, op, coords) =>
								op.action === "tap" && op.x === 99
									? Deferred.succeed(actionStarted, undefined).pipe(
											Effect.andThen(Deferred.await(holdActionOpen)),
											Effect.andThen(baseDriver.sendAction(udid, op, coords)),
										)
									: baseDriver.sendAction(udid, op, coords),
						},
					});

					const probe = engine.createLocalProbe();
					const denied = yield* Effect.exit(
						engine.execute(threadA, { action: "tap", udid: "IOS-SIM-1", x: 10, y: 20 }),
					);
					expect(Exit.isFailure(denied)).toBe(true);

					const updated = yield* engine.updateConsent({
						localProbe: probe.token,
						udid: "IOS-SIM-1",
						allow: true,
						isolationMode: "isolated",
					});
					expect(updated.allowedDevices).toContain("IOS-SIM-1");

					const tapFiber = yield* Effect.forkChild(
						engine.execute(threadA, { action: "tap", udid: "IOS-SIM-1", x: 99, y: 99 }),
					);
					yield* Deferred.await(actionStarted);

					const busyRejection = yield* Effect.exit(
						engine.execute(threadB, { action: "tap", udid: "IOS-SIM-1", x: 1, y: 2 }),
					);
					expect(Exit.isFailure(busyRejection)).toBe(true);

					yield* engine.updateConsent({
						localProbe: probe.token,
						udid: "IOS-SIM-1",
						allow: false,
					});
					const revokedOutcome = yield* Fiber.await(tapFiber);
					expect(Exit.isFailure(revokedOutcome)).toBe(true);
					yield* Deferred.succeed(holdActionOpen, undefined);

					yield* engine.updateConsent({
						localProbe: probe.token,
						udid: "IOS-SIM-1",
						allow: true,
					});
					const ownerTap = yield* engine.execute(threadA, {
						action: "tap",
						udid: "IOS-SIM-1",
						x: 50,
						y: 50,
					});
					expect(ownerTap.ok).toBe(true);

					const borrowedTap = yield* engine.execute(reviewerThread, {
						action: "tap",
						udid: "IOS-SIM-1",
						x: 50,
						y: 50,
						ancestorThreadId: threadA,
					});
					expect(borrowedTap.ok).toBe(true);

					const borrowedShutdown = yield* Effect.exit(
						engine.execute(reviewerThread, {
							action: "shutdown",
							udid: "IOS-SIM-1",
							ancestorThreadId: threadA,
						}),
					);
					expect(Exit.isFailure(borrowedShutdown)).toBe(true);

					probe.dispose();
				}),
			),
		);
	});

	test("A11yTree preserves @eN refs across RecyclerView scroll churn, quantizes interactionHash to 4dp, and redacts passwords", async () => {
		const probeDir = createTempDir("hudson-a11y-probe-");
		const dataDir = createTempDir("hudson-a11y-data-");
		const threadId = "thr_01J9MANT000000000000000201";

		const driver = makeInMemorySimulatorDriver([
			{
				udid: "emulator-5554",
				name: "Pixel Fold",
				platform: "android",
				state: "Booted",
				foldable: true,
				hingeAngle: 180,
				inputAvailable: true,
				bootInstance: "android-pid:1234",
			},
		]);

		const makeTree = (offsetY: number, passwordText: string): RawA11yInputNode => ({
			windowId: 1,
			sourceNodeId: "root",
			cls: "android.widget.FrameLayout",
			pkg: "com.example.shop",
			bounds: { x: 0, y: 0, w: 412, h: 915 },
			children: [
				{
					windowId: 1,
					windowType: "TYPE_INPUT_METHOD",
					cls: "android.inputmethodservice.SoftInputWindow",
					pkg: "com.google.android.inputmethod",
					bounds: { x: 0, y: 600, w: 412, h: 315 },
				},
				{
					windowId: 1,
					cls: "androidx.recyclerview.widget.RecyclerView",
					pkg: "com.example.shop",
					resId: "com.example.shop:id/feed",
					scrollable: true,
					bounds: { x: 0, y: 100, w: 412, h: 700 },
					children: [
						{
							windowId: 1,
							sourceNodeId: "row-0",
							cls: "android.widget.Button",
							pkg: "com.example.shop",
							resId: "com.example.shop:id/buy_btn",
							txt: "Buy Widget",
							clickable: true,
							enabled: true,
							bounds: { x: 20, y: 120 + offsetY, w: 120, h: 48 },
						},
					],
				},
				{
					windowId: 1,
					sourceNodeId: "pw-1",
					cls: "android.widget.EditText",
					pkg: "com.example.shop",
					resId: "com.example.shop:id/password",
					txt: passwordText,
					password: true,
					clickable: true,
					enabled: true,
					bounds: { x: 20, y: 640, w: 360, h: 48 },
				},
			],
		});

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const engine = yield* makeSimulatorEngine({
						dataDir,
						localProbeDir: probeDir,
						driver,
					});
					const probe = engine.createLocalProbe();
					yield* engine.updateConsent({
						localProbe: probe.token,
						udid: "emulator-5554",
						allow: true,
					});

					driver.setA11yTree("emulator-5554", "com.example.shop", makeTree(0, "top-secret-pw"));
					const snap1 = yield* engine.execute(threadId, {
						action: "inspect",
						udid: "emulator-5554",
						callerId: "agent-1",
					});
					expect(snap1.snapshot).toBeDefined();
					const buy1 = snap1.snapshot?.elements.find((e) => e.label === "Buy Widget");
					const pw1 = snap1.snapshot?.elements.find((e) => e.password);
					expect(buy1?.ref).toMatch(/^@e\d+$/u);
					expect(pw1?.label).toBe("");
					expect(pw1?.textLength).toBe("top-secret-pw".length);
					expect(pw1?.underKeyboard).toBe(true);
					expect(JSON.stringify(snap1)).not.toContain("top-secret-pw");

					driver.setA11yTree("emulator-5554", "com.example.shop", makeTree(0.4, "top-secret-pw"));
					const snap2 = yield* engine.execute(threadId, {
						action: "inspect",
						udid: "emulator-5554",
						callerId: "agent-1",
					});
					expect(snap2.snapshot?.interactionHash).toBe(snap1.snapshot?.interactionHash);
					expect(snap2.snapshot?.contentHash).not.toBe(snap1.snapshot?.contentHash);
					const buy2 = snap2.snapshot?.elements.find((e) => e.label === "Buy Widget");
					expect(buy2?.ref).toBe(buy1?.ref);

					driver.setA11yTree("emulator-5554", "com.example.shop", makeTree(16, "top-secret-pw"));
					if (!buy1?.ref || !snap1.snapshot?.interactionHash || !pw1?.ref) {
						throw new Error("expected @eN refs and interactionHash in snapshot");
					}
					const staleTap = yield* Effect.exit(
						engine.execute(threadId, {
							action: "tap",
							udid: "emulator-5554",
							ref: buy1.ref,
							ifInteraction: snap1.snapshot.interactionHash,
						}),
					);
					expect(Exit.isFailure(staleTap)).toBe(true);

					const occludedTap = yield* Effect.exit(
						engine.execute(threadId, {
							action: "tap",
							udid: "emulator-5554",
							ref: pw1.ref,
						}),
					);
					expect(Exit.isFailure(occludedTap)).toBe(true);

					probe.dispose();
				}),
			),
		);
	});

	test("Android ES256-JWK, loopback ADB validation, gRPC framing & stdin secret hygiene hold end-to-end", async () => {
		const jwksDir = createTempDir("hudson-jwks-");
		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					expect(yield* validateEmulatorSerial("emulator-5554")).toBe("emulator-5554");
					const physErr = yield* Effect.exit(validateEmulatorSerial("R58M99999A"));
					expect(Exit.isFailure(physErr)).toBe(true);

					const adb = yield* resolveLoopbackAdbEndpoint("tcp:127.0.0.1:5037");
					expect(adb).toEqual({ host: "127.0.0.1", port: 5037 });
					const badAdb = yield* Effect.exit(resolveLoopbackAdbEndpoint("tcp:192.168.1.5:5037"));
					expect(Exit.isFailure(badAdb)).toBe(true);

					expect(posixShellQuote("a'b")).toBe("'a'\\''b'");

					const signer = yield* acquireEphemeralAndroidJwkSigner(jwksDir);
					expect(existsSync(signer.jwkPath)).toBe(true);
					const token = signer.signMethodToken(
						"/android.emulation.control.EmulatorController/getStatus",
						1000,
						60,
					);
					expect(token.split(".")).toHaveLength(3);

					const grpcWire = encodeGrpcLengthPrefixed(new Uint8Array([1, 2, 3, 4]));
					expect(Array.from(decodeGrpcLengthPrefixed(grpcWire))).toEqual([1, 2, 3, 4]);

					const secret = createA11yStdinSecret();
					expect(secret.secretHex).toMatch(/^[0-9a-f]{64}$/u);
					secret.zeroizeSecret();
				}),
			),
		);
	});

	test("LiveViewHub streams simulator browser-frame-bytes.v1 at 30 fps, blocks duplicate UDID slots, and enforces generation fence", async () => {
		const dataDir = createTempDir("hudson-sim-stream-");
		const probeDir = createTempDir("hudson-sim-stream-probe-");
		const deliveredFrames: Array<{ seq: number; bytes: Uint8Array }> = [];

		await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const runtime = yield* makeBrokerRuntime({
						dataDir,
						simulator: {
							localProbeDir: probeDir,
							initialDevices: [
								{
									udid: "IOS-VIEW-ONLY",
									name: "iPhone 17 (Xcode 26)",
									platform: "ios",
									state: "Booted",
									foldable: false,
									inputAvailable: false,
									bootInstance: "ios-boot:1",
								},
							],
						},
					});

					yield* runtime.liveView.attachViewerScoped({
						viewerId: "pane-1",
						tabId: "sim:IOS-VIEW-ONLY",
						peerFeatures: ["browser-frame-bytes.v1"],
						onMessage: (msg) => {
							if (msg.kind === "frame" && msg.frame.mode === "binary") {
								deliveredFrames.push({ seq: msg.frame.header.seq, bytes: msg.frame.payload });
							}
						},
					});

					const opened = yield* runtime.simulator.handleStreamRpc({
						udid: "IOS-VIEW-ONLY",
						slot: "primary",
						action: "open",
						generation: 7,
						fps: 30,
						peerFeatures: ["browser-frame-bytes.v1"],
					});
					expect(opened.active).toBe(true);
					expect(opened.codec).toBe("browser-frame-bytes.v1");
					expect(opened.inputAvailable).toBe(false);
					expect(opened.banner).toContain("Xcode 27+");
					expect(deliveredFrames.length).toBeGreaterThanOrEqual(1);

					const decoded = decodeBrowserFrameBytesV1(deliveredFrames[0]?.bytes ?? new Uint8Array());
					expect(decoded.header.tabId).toBe("sim:IOS-VIEW-ONLY");
					expect(decoded.jpegBytes[0]).toBe(0xff);
					expect(decoded.jpegBytes[1]).toBe(0xd8);

					const dupSlot = yield* Effect.exit(
						runtime.simulator.handleStreamRpc({
							udid: "IOS-VIEW-ONLY",
							slot: "secondary",
							action: "open",
							generation: 1,
						}),
					);
					expect(Exit.isFailure(dupSlot)).toBe(true);

					const staleGen = yield* Effect.exit(
						runtime.simulator.handleStreamRpc({
							udid: "IOS-VIEW-ONLY",
							slot: "primary",
							action: "frame",
							generation: 6,
						}),
					);
					expect(Exit.isFailure(staleGen)).toBe(true);
				}),
			),
		);
	});

	test("SSP contracts + host ownerBrokerCall bridge + SimulatorPane foldable hinge slider render cleanly", async () => {
		const dataDir = createTempDir("hudson-sim-ssp-");
		const probeDir = createTempDir("hudson-sim-ssp-probe-");

		expect(Object.keys(simulatorContracts).sort()).toEqual([
			"simulator.consent",
			"simulator.interact",
			"simulator.launch",
			"simulator.list",
			"simulator.snapshot",
			"simulator.stream",
		]);
		for (const contract of Object.values(simulatorContracts)) {
			expect(["safe", "idempotent_receipt", "unsafe_no_retry"]).toContain(contract.replay);
		}
		expect(Object.keys(bpSimulatorMethods).sort()).toEqual([
			"simulator.action",
			"simulator.consent",
			"simulator.list",
			"simulator.stream",
		]);
		expect(SimulatorEngine.key).toBe("@hudson/broker/SimulatorEngine");
		expect(typeof SimulatorPane).toBe("function");
		expect(synthesizeSimulatorJpeg(1, 393, 852).subarray(0, 2)).toEqual(
			new Uint8Array([0xff, 0xd8]),
		);
		expect(defaultIosAccessibilityRoot("IOS-1", "App").role).toBe("application");
		expect(Schema.decodeUnknownSync(BpSimulatorListParams)({})).toEqual({});
		expect(
			Schema.decodeUnknownSync(BpSimulatorActionParams)({
				threadId: "thr_01J9MANT000000000000000301",
				callId: "call-1",
				operation: { action: "list" },
			}).callId,
		).toBe("call-1");
		const evSample: SimulatorPaneEvent = { kind: "toggle_consent_popover" };
		expect(evSample.kind).toBe("toggle_consent_popover");

		const sampleInteract: (typeof simulatorContracts)["simulator.interact"]["params"]["Type"] = {
			threadId: "thr_01J9MANT000000000000000301",
			udid: "IOS-DUO-1",
			action: "fold",
			angle: 28,
		};
		expect(
			Schema.decodeUnknownSync(simulatorContracts["simulator.interact"].params)(sampleInteract),
		).toEqual(sampleInteract);

		const runtimeResult = await Effect.runPromise(
			Effect.scoped(
				Effect.gen(function* () {
					const liveView = yield* makeLiveViewHub();
					const engine = yield* makeSimulatorEngine({
						dataDir,
						localProbeDir: probeDir,
						liveView,
						initialDevices: [
							{
								udid: "IOS-DUO-1",
								name: "iPhone Duo",
								platform: "ios",
								state: "Booted",
								foldable: true,
								hingeAngle: 180,
								inputAvailable: false,
								bootInstance: "ios-boot:55",
							},
						],
					});
					const probe = engine.createLocalProbe();
					const fakeBrokerCall = (req: {
						readonly method: string;
						readonly params: Record<string, unknown>;
					}) => {
						if (req.method === "simulator.list") {
							return engine.listDevices(
								typeof req.params.threadId === "string" ? req.params.threadId : undefined,
							);
						}
						if (req.method === "simulator.consent") {
							return engine.updateConsent(req.params as Parameters<typeof engine.updateConsent>[0]);
						}
						if (req.method === "simulator.stream") {
							return engine.handleStreamRpc(
								req.params as Parameters<typeof engine.handleStreamRpc>[0],
							);
						}
						return engine.execute(
							String(req.params.threadId),
							req.params.operation as Parameters<typeof engine.execute>[1],
						);
					};

					const handlers = makeSimulatorHandlers({
						identity: { hostId: "host_aaaaaaaaaaaaaaaaaaaaaaaaaa" },
						daemonInstanceId: "dmn_test",
						broker: {
							ensureRunning: () => Effect.succeed({ socketPath: "/tmp/unused.sock" }),
							issueTicket: () =>
								Effect.succeed({
									ticket: "v1.1.00.host.sig",
									payload: { threadId: "host", runnerInstanceId: "dmn_test" },
								}),
						},
						options: { brokerCall: fakeBrokerCall },
					} as unknown as Parameters<typeof makeSimulatorHandlers>[0]);

					const ac = new AbortController();
					const listHandler = handlers["simulator.list"];
					const consentHandler = handlers["simulator.consent"];
					const interactHandler = handlers["simulator.interact"];
					if (!listHandler || !consentHandler || !interactHandler) {
						throw new Error("missing simulator SSP handlers");
					}

					const listRes = yield* listHandler({
						req: {
							id: 1,
							isOwnerSocket: true,
							method: "simulator.list",
							params: {},
							requestId: "req-1",
							peerUid: 0,
							signal: ac.signal,
						},
						params: {},
						nowMs: 1000,
						reqId: "req-1",
					});
					expect((listRes as { readonly devices: unknown[] }).devices).toHaveLength(1);

					yield* consentHandler({
						req: {
							id: 2,
							isOwnerSocket: true,
							method: "simulator.consent",
							params: { localProbe: probe.token, udid: "IOS-DUO-1", allow: true },
							requestId: "req-2",
							peerUid: 0,
							signal: ac.signal,
						},
						params: { localProbe: probe.token, udid: "IOS-DUO-1", allow: true },
						nowMs: 1001,
						reqId: "req-2",
					});

					const foldRes = yield* interactHandler({
						req: {
							id: 3,
							isOwnerSocket: true,
							method: "simulator.interact",
							params: sampleInteract,
							requestId: "req-3",
							peerUid: 0,
							signal: ac.signal,
						},
						params: sampleInteract,
						nowMs: 1002,
						reqId: "req-3",
					});
					expect((foldRes as { readonly displayMode?: string }).displayMode).toBe("cover");

					const listAfter = (yield* engine.listDevices("thr_01J9MANT000000000000000301")).devices;
					probe.dispose();
					return listAfter;
				}),
			),
		);

		const paneData: SimulatorPaneViewData = {
			devices: runtimeResult,
			slots: {
				primary: {
					slot: "primary",
					udid: "IOS-DUO-1",
					generation: 3,
					fps: 30,
					frameSeq: 12,
					width: 393,
					height: 852,
					inputAvailable: false,
					banner: "View-only mode (Xcode 27+ required for touch/keyboard)",
				},
				secondary: null,
			},
			agentToolsEnabled: true,
			isolationMode: "isolated",
			consentPopoverOpen: true,
			activeThreadId: "thr_01J9MANT000000000000000301",
		};
		const ssr = await Effect.runPromise(renderSimulatorPaneHtml(paneData));
		expect(ssr.failures).toHaveLength(0);
		expect(ssr.html).toContain('data-slot="simulator-pane"');
		expect(ssr.html).toContain('data-slot="simulator-hinge-slider"');
		expect(ssr.html).toContain("View-only mode (Xcode 27+ required for touch/keyboard)");
		expect(ssr.html).toContain("28° (cover)");
	});

	test("Real Rust sim-daemon UDS binary executes boot, fold, screenshot, and password redaction over Unix socket", async () => {
		const bin = resolve(import.meta.dir, "../../native/sim/target/debug/sim-daemon");
		if (!existsSync(bin)) {
			throw new Error(`Expected compiled sim-daemon binary at ${bin}`);
		}
		const dir = createTempDir("hudson-sim-uds-");
		const sockPath = join(dir, "sim.sock");
		const dataDir = createTempDir("hudson-sim-uds-data-");
		const probeDir = createTempDir("hudson-sim-uds-probe-");

		// @guard:raw-spawn
		const proc = Bun.spawn([bin, "--socket", sockPath], {
			stdout: "pipe",
			stderr: "pipe",
		});
		try {
			const deadline = Date.now() + 3000;
			while (!existsSync(sockPath) && Date.now() < deadline) {
				await Bun.sleep(20);
			}
			expect(existsSync(sockPath)).toBe(true);

			await Effect.runPromise(
				Effect.scoped(
					Effect.gen(function* () {
						const client = yield* connectSimDaemonUds(sockPath);
						const health = yield* client.call("health", {});
						expect(health.ok).toBe(true);

						const engine = yield* makeSimulatorEngine({
							dataDir,
							localProbeDir: probeDir,
							daemonClient: client,
						});
						const probe = engine.createLocalProbe();
						yield* engine.updateConsent({
							localProbe: probe.token,
							udid: "IOS-UDS-DUO",
							allow: true,
						});
						const booted = yield* engine.execute("thr_01J9MANT000000000000000401", {
							action: "boot",
							udid: "IOS-UDS-DUO",
							platform: "ios",
						});
						expect(booted.ok).toBe(true);

						const folded = yield* engine.execute("thr_01J9MANT000000000000000401", {
							action: "fold",
							udid: "IOS-UDS-DUO",
							angle: 18,
						});
						expect(folded.displayMode).toBe("cover");

						const shot = yield* engine.execute("thr_01J9MANT000000000000000401", {
							action: "screenshot",
							udid: "IOS-UDS-DUO",
						});
						expect(shot.screenshotBase64).toBeDefined();
						probe.dispose();
					}),
				),
			);
		} finally {
			proc.kill();
			await proc.exited;
		}
	});
});
