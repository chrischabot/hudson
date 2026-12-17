export const WATCHDOG_TIMEOUT_MS = 32_000;
export const DEFAULT_CALL_DRAIN_MS = 5_000;
export const DEFAULT_RECONCILE_INTERVAL_MS = 5_000;
export const DEFAULT_DISK_PRESSURE_INTERVAL_MS = 15_000;
export const DEFAULT_DELIVERY_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_SCHEDULER_INTERVAL_MS = 5_000;
export const MIN_RECOMMENDED_FD_LIMIT = 1_024;

export type ShutdownReason = "stop" | "swap" | "uninstall" | "fatal";
