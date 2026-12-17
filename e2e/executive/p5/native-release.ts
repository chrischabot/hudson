import { createHash } from "node:crypto";
import { readdir, readFile, readlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

async function command(args: string[], log?: string) {
	const process = Bun.spawn(args, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [status, out, err] = await Promise.all([
		process.exited,
		new Response(process.stdout).text(),
		new Response(process.stderr).text(),
	]);
	if (log) await writeFile(log, out + err, { mode: 0o600 });
	if (status !== 0) throw new Error(`${args[0]} ${args[1]} failed: ${err.slice(-1500)}`);
	return out;
}
async function bundleDigest(root: string) {
	const hash = createHash("sha256");
	async function visit(parent: string) {
		for (const item of (await readdir(join(root, parent), { withFileTypes: true })).sort((a, b) =>
			a.name.localeCompare(b.name, "en"),
		)) {
			const name = join(parent, item.name);
			if (item.isDirectory()) await visit(name);
			else {
				const data = item.isSymbolicLink()
					? Buffer.from(await readlink(join(root, name)))
					: await readFile(join(root, name));
				hash
					.update(JSON.stringify([name, item.isSymbolicLink() ? "link" : "file", data.length]))
					.update(data);
			}
		}
	}
	await visit("");
	return hash.digest("hex");
}
export async function buildNativeCandidate(root: string, evidence: string, device: string) {
	const project = join(root, "apps/mobile/ios/App/App.xcodeproj");
	const resolved = JSON.parse(
		await readFile(
			join(project, "project.xcworkspace/xcshareddata/swiftpm/Package.resolved"),
			"utf8",
		),
	) as { pins: { identity: string; state: { revision: string } }[] };
	const derived = join(homedir(), "Library/Developer/Xcode/DerivedData");
	const caches = process.env.HUDSON_IOS_PACKAGES
		? [process.env.HUDSON_IOS_PACKAGES]
		: (await readdir(derived))
				.filter((n) => n.startsWith("App-"))
				.map((n) => join(derived, n, "SourcePackages"));
	let packages: string | undefined;
	for (const cache of caches) {
		const revisions = await Promise.all(
			resolved.pins.map((pin) =>
				command(["git", "-C", join(cache, "checkouts", pin.identity), "rev-parse", "HEAD"]).catch(
					() => "",
				),
			),
		);
		if (resolved.pins.every((pin, i) => revisions[i]?.trim() === pin.state.revision)) {
			packages = cache;
			break;
		}
	}
	if (!packages)
		throw new Error("The resolved iOS package revisions are missing from the offline cache.");
	const devices = JSON.parse(
		await command(["xcrun", "simctl", "list", "devices", "booted", "--json"]),
	).devices as Record<string, { name: string; udid: string }[]>;
	const selected = Object.entries(devices)
		.flatMap(([runtime, rows]) =>
			rows.filter((row) => row.udid === device).map((row) => ({ ...row, runtime })),
		)
		.at(0);
	if (!selected) throw new Error("The bound iOS release simulator must be booted.");
	const build = join(evidence, "ios-build");
	await command(
		[
			"xcodebuild",
			"-project",
			project,
			"-scheme",
			"App",
			"-configuration",
			"Debug",
			"-destination",
			`id=${device}`,
			"-disableAutomaticPackageResolution",
			"-onlyUsePackageVersionsFromResolvedFile",
			"-skipPackageUpdates",
			"-clonedSourcePackagesDirPath",
			packages,
			"-derivedDataPath",
			build,
			"CODE_SIGNING_ALLOWED=NO",
			"build",
		],
		join(evidence, "xcodebuild.log"),
	);
	const bundle = join(build, "Build/Products/Debug-iphonesimulator/App.app");
	const application = (
		await command(["plutil", "-extract", "CFBundleIdentifier", "raw", join(bundle, "Info.plist")])
	).trim();
	if (application !== "com.hudson.app") throw new Error("Unexpected candidate bundle identifier.");
	const digest = await bundleDigest(bundle);
	await command(["xcrun", "simctl", "install", device, bundle]);
	const installed = (
		await command(["xcrun", "simctl", "get_app_container", device, application, "app"])
	).trim();
	if ((await bundleDigest(installed)) !== digest)
		throw new Error("Installed simulator bundle differs from the build.");
	const result = {
		application,
		digest,
		device: selected.udid,
		name: selected.name,
		os: selected.runtime,
	};
	await writeFile(join(evidence, "ios-candidate.json"), JSON.stringify(result, null, 2), {
		mode: 0o600,
	});
	return result;
}
