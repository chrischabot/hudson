# Ring 6B Electron qualification

Host `darwin-arm64`. The locked Ring 6A receipt covers CLI launch. ADR-E08 resolves on `ring6a-thin-electron`; per-OS packaged qualification requires matching hardware runs.

The archived CLI binary matches the locked digest: false. In 50 launches, its measured p50/p95 was 10.48/12.36 ms. The locked p50/p95 was 8.80/9.83 ms.

## Electron renderer workloads

W1 measures mount to rendered thread in two headless DOM windows. W2 measures 200 observed DOM updates on the mounted Electron shell. W7 exercises the shared viewer workload in that document. W8 checks each token in two DOMs and the TUI process. All timing values are milliseconds.

| Renderer | W1 mount p50 | W2 token p95 | W7 teardown cycles / result | W8 tokens / distinct sends |
| -------- | -----------: | -----------: | --------------------------- | -------------------------- |
| electron |         5.72 |         1.33 | 50 / fail                   | 6 / 3                      |

## ADR-E08 decisions

| Target       | Deployment mode | Release shell        | Packaged status   |
| ------------ | --------------- | -------------------- | ----------------- |
| darwin-arm64 | local-daemon    | ring6a-thin-electron | hardware-required |
| darwin-x64   | local-daemon    | ring6a-thin-electron | hardware-required |
| linux-arm64  | local-daemon    | ring6a-thin-electron | hardware-required |
| linux-x64    | local-daemon    | ring6a-thin-electron | hardware-required |
| win32-x64    | remote-shell    | ring6a-thin-electron | hardware-required |

Outstanding hardware evidence includes matched packaged Electron whole-tree footprint/PSS and Windows private working set, visible packaged cold/warm input-to-paint, Windows remote-shell session, interactive passkeys, APNs/notification delivery, installed signed update and rollback.
