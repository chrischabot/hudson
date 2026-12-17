#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)"

sha256() {
	if command -v sha256sum >/dev/null 2>&1; then
		sha256sum
	else
		shasum -a 256
	fi
}

image="${HH_DEV_IMAGE:-}"
if [[ -z "${image}" ]]; then
	tag="$(cat "${root}/Dockerfile.dev" "${root}/.bun-version" "${root}/.devcontainer/entrypoint.sh" | sha256 | cut -c1-16)"
	image="hudson-hawk-dev:${tag}"
	if [[ "${HH_DEV_REBUILD:-0}" == 1 ]] || ! docker image inspect "${image}" >/dev/null 2>&1; then
		docker build --file "${root}/Dockerfile.dev" --tag "${image}" "${root}" >&2
	fi
fi

checkout="$(printf '%s' "${root}" | sha256 | cut -c1-8)"
prefix="hudson-hawk-dev-${checkout}"

volume() {
	local name="$1" target="$2"
	if ! docker volume inspect "${name}" >/dev/null 2>&1; then
		docker volume create --label "com.hudson-hawk.dev.checkout=${root}" "${name}" >/dev/null
	fi
	args+=(--mount "type=volume,src=${name},dst=${target}")
}

args=(--rm --init --interactive --hostname hudson-hawk-dev)
if [[ -t 0 && -t 1 ]]; then
	args+=(--tty)
fi
args+=(--mount "type=bind,src=${root},dst=/workspace")

volume "${prefix}-nm-root" /workspace/node_modules
mapfile -t workspaces < <(
	docker run --rm --entrypoint bash --mount "type=bind,src=${root},dst=/workspace,readonly" "${image}" \
		/workspace/.devcontainer/workspace-dirs.sh /workspace
)
for dir in "${workspaces[@]}"; do
	[[ -n "${dir}" ]] || continue
	volume "${prefix}-nm-${dir//\//-}" "/workspace/${dir}/node_modules"
done
volume "${prefix}-browse-target" /workspace/native/browse/target
volume "${prefix}-tsc-cache" /workspace/.cache/tsc
volume hudson-hawk-dev-bun-cache /home/dev/.bun/install/cache
volume hudson-hawk-dev-cargo-registry /usr/local/cargo/registry

if [[ "${HH_DEV_SANDBOX:-1}" == 1 ]]; then
	args+=(--security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined)
fi

if [[ "$(uname -s)" == Linux ]]; then
	args+=(--env "HOST_UID=$(id -u)" --env "HOST_GID=$(id -g)")
fi

workdir=/workspace
cwd="$(pwd -P)"
if [[ "${cwd}" == "${root}" || "${cwd}" == "${root}/"* ]]; then
	workdir="/workspace${cwd#"${root}"}"
fi
args+=(--workdir "${workdir}")
if [[ -n "${TERM:-}" ]]; then
	args+=(--env "TERM=${TERM}")
fi

if (($# == 0)); then
	set -- bash -l
fi

exec docker run "${args[@]}" "${image}" "$@"
