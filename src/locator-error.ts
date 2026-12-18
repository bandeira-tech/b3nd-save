/**
 * @module
 * The error for a caller's locator mistake. Its own module so `./url` can
 * raise it without importing anything else.
 */

/**
 * A locator this package's grammar rejects: an unknown read parameter, a
 * wildcard without `?fn=`, a value out of range. It is the caller's
 * mistake, not a storage failure, so it carries `code: "INVALID_URI"`
 * (the string value of `ErrorCode.INVALID_URI` in b3nd-core). A transport
 * can read that code and answer the caller with a 4xx instead of a 5xx
 * without importing this package.
 */
export class LocatorError extends Error {
  readonly code = "INVALID_URI";
  constructor(message: string) {
    super(message);
    this.name = "LocatorError";
  }
}
