// Request caps are needed before loading a parity host or reading its body.

/** Covers 6x JSON \uXXXX escaping of 256 KiB write payloads and MAX_PROJECT_IDS (1000) x 240-char parity IDs plus wrapper JSON. */
export const PROJECT_PARITY_WRITE_MAX_BYTES = 1600 * 1024;
export const TELEMETRY_PARITY_WRITE_MAX_BYTES = 16 * 1024;
