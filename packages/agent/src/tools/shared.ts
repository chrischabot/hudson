export const MAX_READ_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_READ_BINARY_BYTES = 64 * 1024 * 1024;
export const DIR_MAX_ENTRIES = 500;

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
