/**
 * Reading a failed request. The no-double-bell rule turns on one question —
 * could the request have reached Protect? — so the answer lives in one place.
 */

/** Failures that provably happened before anything could have been sent. */
const PRE_TRANSMISSION_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);

export function errorCode(err: unknown): string | undefined {
  for (let e = err as { code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    if (typeof e.code === "string") return e.code;
  }
  return undefined;
}

/** Flattens err.cause chains — undici's "fetch failed" hides the real code. */
export function errorDetail(err: unknown): string {
  const parts: string[] = [];
  for (let e = err as { message?: string; code?: unknown; cause?: unknown } | undefined; e; e = e.cause as typeof e) {
    // Only string codes (ECONNRESET…): a DOMException's `code` is a legacy number.
    parts.push([typeof e.code === "string" ? e.code : "", e.message].filter(Boolean).join(" ") || String(e));
  }
  return parts.join(" <- ").slice(0, 400) || "unknown error";
}

export function isPreTransmission(err: unknown): boolean {
  const code = errorCode(err);
  return code !== undefined && PRE_TRANSMISSION_CODES.has(code);
}

/** An earlier open lost the speaker to another delivery. Do not retry it over the relay. */
export class SpeakerInUse extends Error {}
