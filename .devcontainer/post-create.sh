#!/usr/bin/env bash
set -euo pipefail

cd /workspace
mapfile -t workspaces < <(bash .devcontainer/workspace-dirs.sh /workspace)

unmasked=()
for target in /workspace/node_modules "${workspaces[@]/#//workspace/}"; do
	target="${target%/node_modules}/node_modules"
	if ! mountpoint -q "${target}"; then
		unmasked+=("${target}")
	fi
done

if ((${#unmasked[@]} > 0)); then
	printf 'These node_modules directories are not masked by a container volume, so bun install would overwrite the host copies:\n' >&2
	printf '  %s\n' "${unmasked[@]}" >&2
	printf 'Add a mount for each to .devcontainer/devcontainer.json and rebuild the container.\n' >&2
	exit 1
fi

bun install --frozen-lockfile
