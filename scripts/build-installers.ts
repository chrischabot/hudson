import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
	RELEASE_CHANNELS,
	RELEASE_TARGETS,
	type ReleaseTarget,
	type StandardReleaseChannel,
} from "@hudson/protocol/release";
import {
	createDesktopInstallerPlan,
	DESKTOP_V1_FUSE_VERSION,
	DESKTOP_V1_FUSES,
	type DesktopInstallerPlan,
} from "../apps/desktop/src/fuses-and-packaging.ts";

interface GeneratedInstallerBundle {
	readonly target: ReleaseTarget;
	readonly plan: DesktopInstallerPlan;
	readonly files: Readonly<Record<string, string>>;
}

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function renderMacInstallerFiles(plan: DesktopInstallerPlan): Record<string, string> {
	const pkgId = `${plan.bundleId}.pkg`;
	const distributionXml = `<?xml version="1.0" encoding="utf-8"?>
<installer-gui-script minSpecVersion="2">
  <title>Hudson ${plan.version}</title>
  <organization>${plan.bundleId}</organization>
  <options customize="never" require-scripts="false" hostArchitectures="${plan.target === "darwin-arm64" ? "arm64" : "x86_64"}"/>
  <choices-outline>
    <line choice="default">
      <line choice="${pkgId}"/>
    </line>
  </choices-outline>
  <choice id="default"/>
  <choice id="${pkgId}" visible="false">
    <pkg-ref id="${pkgId}"/>
  </choice>
  <pkg-ref id="${pkgId}" version="${plan.version}" onConclusion="none">Hudson-Component.pkg</pkg-ref>
</installer-gui-script>
`;
	const buildScript = `#!/bin/sh
set -euo pipefail
APP_BUNDLE="\${1:?Hudson.app required}"
IDENTITY="\${HUDSON_CODESIGN_IDENTITY:?Developer ID Application required}"
INSTALLER_IDENTITY="\${HUDSON_INSTALLER_IDENTITY:?Developer ID Installer required}"
OUT_DIR="\${2:-.}"
codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE"
hdiutil create -volname "Hudson ${plan.version}" -srcfolder "$APP_BUNDLE" -ov -format UDZO "$OUT_DIR/Hudson-${plan.version}-${plan.target}.dmg"
codesign --force --timestamp --sign "$IDENTITY" "$OUT_DIR/Hudson-${plan.version}-${plan.target}.dmg"
pkgbuild --component "$APP_BUNDLE" --install-location "/Applications" --version "${plan.version}" --identifier "${pkgId}" "$OUT_DIR/Hudson-Component.pkg"
productbuild --distribution "distribution.xml" --package-path "$OUT_DIR" --sign "$INSTALLER_IDENTITY" "$OUT_DIR/Hudson-${plan.version}-${plan.target}.pkg"
`;
	return {
		"distribution.xml": distributionXml,
		"build-mac-installer.sh": buildScript,
	};
}

function renderWindowsInstallerFiles(plan: DesktopInstallerPlan): Record<string, string> {
	const wxs = `<?xml version="1.0" encoding="UTF-8"?>
<Wix xmlns="http://wixtoolset.org/schemas/v4/wxs">
  <Package Name="Hudson" Manufacturer="Hudson" Version="${plan.version}" UpgradeCode="A8D4C4E2-3B9A-4E6D-9B2C-6F1A4D7E9012" Scope="perMachine">
    <MajorUpgrade DowngradeErrorMessage="A newer version of Hudson is already installed." />
    <MediaTemplate EmbedCab="yes" />
    <StandardDirectory Id="ProgramFiles64Folder">
      <Directory Id="INSTALLFOLDER" Name="Hudson">
        <Component Id="MainExecutable" Guid="*">
          <File Id="HudsonExe" Source="Hudson.exe" KeyPath="yes" />
        </Component>
      </Directory>
    </StandardDirectory>
    <Feature Id="ProductFeature" Title="Hudson Desktop" Level="1">
      <ComponentRef Id="MainExecutable" />
    </Feature>
  </Package>
</Wix>
`;
	const nsi = `!define PRODUCT_NAME "Hudson"
!define PRODUCT_VERSION "${plan.version}"
!define PRODUCT_BUNDLE_ID "${plan.bundleId}"
Name "\${PRODUCT_NAME} \${PRODUCT_VERSION}"
OutFile "Hudson-Setup-${plan.version}-${plan.target}.exe"
InstallDir "$LOCALAPPDATA\\Programs\\Hudson"
RequestExecutionLevel user
Section "MainSection" SEC01
  SetOutPath "$INSTDIR"
  File /r "dist\\*.*"
  WriteUninstaller "$INSTDIR\\uninstall.exe"
SectionEnd
Section "Uninstall"
  Delete "$INSTDIR\\uninstall.exe"
  RMDir /r "$INSTDIR"
SectionEnd
`;
	return {
		"hudson.wxs": wxs,
		"hudson.nsi": nsi,
	};
}

function renderLinuxInstallerFiles(plan: DesktopInstallerPlan): Record<string, string> {
	const debArch = plan.target === "linux-arm64" ? "arm64" : "amd64";
	const rpmArch = plan.target === "linux-arm64" ? "aarch64" : "x86_64";
	const control = `Package: hudson-desktop
Version: ${plan.version}
Architecture: ${debArch}
Maintainer: Hudson Engineering <release@hudson.example.invalid>
Depends: libc6 (>= 2.35), libgtk-3-0, libnss3, libasound2
Section: utils
Priority: optional
Description: Hudson durable AI agent workbench (${plan.channel})
`;
	const postinst = `#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1; then
  systemctl daemon-reload || true
fi
`;
	const prerm = `#!/bin/sh
set -e
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user stop hudson-host.service hudson-healer.timer 2>/dev/null || true
fi
`;
	const rpmSpec = `Name: hudson-desktop
Version: ${plan.version}
Release: 1
Summary: Hudson durable AI agent workbench
License: MIT
BuildArch: ${rpmArch}

%description
Hudson desktop and bundled host runtime (${plan.channel}).

%install
mkdir -p %{buildroot}/usr/lib/hudson
cp -a %{_sourcedir}/app/* %{buildroot}/usr/lib/hudson/

%files
/usr/lib/hudson
/usr/lib/systemd/user/hudson-host.service
/usr/lib/systemd/user/hudson-healer.service
/usr/lib/systemd/user/hudson-healer.timer
`;
	const hostService = `[Unit]
Description=Hudson Host Daemon
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/lib/hudson/resources/host/hudson daemon run
Restart=always
RestartSec=2
KillMode=process
OOMPolicy=continue
TimeoutStopSec=120
Environment=HUDSON_PACKAGE_MANAGER=1

[Install]
WantedBy=default.target
`;
	const healerService = `[Unit]
Description=Hudson Self-Healer Check

[Service]
Type=oneshot
ExecStart=/usr/lib/hudson/resources/host/hudson-healer --home %h/.hudson
`;
	const healerTimer = `[Unit]
Description=Hourly Hudson Self-Healer Timer

[Timer]
OnBootSec=2m
OnUnitActiveSec=1h
Persistent=true

[Install]
WantedBy=timers.target
`;
	return {
		"DEBIAN/control": control,
		"DEBIAN/postinst": postinst,
		"DEBIAN/prerm": prerm,
		"hudson.spec": rpmSpec,
		"systemd/hudson-host.service": hostService,
		"systemd/hudson-healer.service": healerService,
		"systemd/hudson-healer.timer": healerTimer,
	};
}

function buildInstallerBundle(options: {
	readonly target: ReleaseTarget;
	readonly version: string;
	readonly channel?: StandardReleaseChannel;
	readonly bundleId?: string;
}): GeneratedInstallerBundle {
	const plan = createDesktopInstallerPlan(options);
	if (!plan.fuseAudit.ok) {
		throw new Error(
			`Electron ${DESKTOP_V1_FUSE_VERSION} fuse audit failed: ${JSON.stringify(plan.fuseAudit.mismatches)}`,
		);
	}
	const files = options.target.startsWith("darwin-")
		? renderMacInstallerFiles(plan)
		: options.target.startsWith("windows-")
			? renderWindowsInstallerFiles(plan)
			: renderLinuxInstallerFiles(plan);
	return { target: options.target, plan, files };
}

function writeInstallerArtifacts(options: {
	readonly targets?: readonly ReleaseTarget[];
	readonly version: string;
	readonly channel?: StandardReleaseChannel;
	readonly outDir: string;
}): {
	readonly outDir: string;
	readonly manifestPath: string;
	readonly targets: readonly ReleaseTarget[];
	readonly fileCount: number;
} {
	const targets = options.targets ?? RELEASE_TARGETS;
	const outDir = resolve(options.outDir);
	mkdirSync(outDir, { recursive: true });
	const manifestTargets: Array<{
		readonly target: ReleaseTarget;
		readonly plan: DesktopInstallerPlan;
		readonly files: Readonly<Record<string, string>>;
	}> = [];
	let fileCount = 0;

	for (const target of targets) {
		const bundle = buildInstallerBundle({
			target,
			version: options.version,
			...(options.channel !== undefined ? { channel: options.channel } : {}),
		});
		const targetDir = join(outDir, target);
		const digests: Record<string, string> = {};
		for (const [relPath, content] of Object.entries(bundle.files)) {
			const abs = join(targetDir, relPath);
			mkdirSync(join(abs, ".."), { recursive: true });
			writeFileSync(abs, content, "utf8");
			digests[relPath] = sha256Text(content);
			fileCount += 1;
		}
		manifestTargets.push({ target, plan: bundle.plan, files: digests });
	}

	const manifestPath = join(outDir, "installer-manifest.json");
	writeFileSync(
		manifestPath,
		`${JSON.stringify(
			{
				schemaVersion: 1,
				fuseVersion: DESKTOP_V1_FUSE_VERSION,
				fuses: DESKTOP_V1_FUSES,
				targets: manifestTargets,
			},
			null,
			"\t",
		)}\n`,
		"utf8",
	);

	return { outDir, manifestPath, targets, fileCount };
}

function isReleaseTarget(value: string): value is ReleaseTarget {
	return (RELEASE_TARGETS as readonly string[]).includes(value);
}

function isReleaseChannel(value: string): value is StandardReleaseChannel {
	return (RELEASE_CHANNELS as readonly string[]).includes(value);
}

if (import.meta.main) {
	const { values } = parseArgs({
		args: process.argv.slice(2),
		options: {
			target: { type: "string", default: "all" },
			version: { type: "string", default: "1.0.0" },
			channel: { type: "string", default: "stable" },
			"out-dir": { type: "string", default: "dist/installers" },
		},
	});
	const channelRaw = values.channel;
	if (!isReleaseChannel(channelRaw)) {
		throw new Error(`Invalid channel: ${channelRaw}`);
	}
	const targetRaw = values.target;
	const targets: readonly ReleaseTarget[] =
		targetRaw === "all"
			? RELEASE_TARGETS
			: isReleaseTarget(targetRaw)
				? [targetRaw]
				: (() => {
						throw new Error(`Invalid target: ${targetRaw}`);
					})();
	const written = writeInstallerArtifacts({
		targets,
		version: values.version,
		channel: channelRaw,
		outDir: values["out-dir"],
	});
	process.stdout.write(`${JSON.stringify(written)}\n`);
}
