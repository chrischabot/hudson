#!/usr/bin/env bash
set -euo pipefail

cd "${1:-/workspace}"
bun -e '
const manifest = await Bun.file("package.json").json();
const patterns = Array.isArray(manifest.workspaces) ? manifest.workspaces : (manifest.workspaces?.packages ?? []);
const dirs = new Set();
for (const pattern of patterns) {
	for await (const match of new Bun.Glob(pattern + "/package.json").scan({ onlyFiles: true })) {
		dirs.add(match.slice(0, -"/package.json".length));
	}
}
console.log([...dirs].sort().join("\n"));
'
