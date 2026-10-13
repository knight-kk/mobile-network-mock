/** A misuse of the mobile network route API, or a device/proxy setup failure. */
export class MobileMockError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MobileMockError";
  }
}

/** Backward-compatible alias for AndroidMockError */
export const AndroidMockError = MobileMockError;
export type AndroidMockError = MobileMockError;

export function asError(value: unknown): Error {
  if (value instanceof Error) return value;
  return new MobileMockError(typeof value === "string" ? value : "route handler failed");
}
