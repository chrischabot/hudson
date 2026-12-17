#!/usr/bin/env bash
set -euo pipefail

if [[ "$(id -u)" != 0 ]]; then
	exec "$@"
fi

if [[ -n "${HOST_GID:-}" && "${HOST_GID}" != "$(id -g dev)" ]]; then
	groupmod --non-unique --gid "${HOST_GID}" dev
fi
if [[ -n "${HOST_UID:-}" && "${HOST_UID}" != "$(id -u dev)" ]]; then
	usermod --non-unique --uid "${HOST_UID}" dev
	chown -R dev:dev /home/dev
fi

dev_uid="$(id -u dev)"
mapfile -t owned < <(
	awk '$5 ~ /^\/workspace\/(.+\/)?(node_modules|target|\.cache\/tsc)$/ { print $5 }' /proc/self/mountinfo
)
owned+=(/home/dev/.bun/install/cache /usr/local/cargo/registry)
for dir in "${owned[@]}"; do
	if [[ -d "${dir}" && "$(stat -c %u "${dir}")" != "${dev_uid}" ]]; then
		chown -R dev:dev "${dir}"
	fi
done

export HOME=/home/dev USER=dev LOGNAME=dev
exec setpriv --reuid=dev --regid=dev --init-groups -- "$@"
