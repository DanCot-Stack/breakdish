import { isValidBetterAuthTargetBoundarySummary } from "./better-auth-connection-target.mjs";

const EMITTED_MARKER = Symbol.for("breakdish.better-auth.connection-target-marker-emitted.v2");

/**
 * Better Auth's config loader retries a failed native config import through
 * jiti, which may itself retry a failed native import through transpilation.
 * A fail-closed target guard throws after reporting its mismatch, so that config
 * can be evaluated repeatedly in one CLI process. Keep the sanitized marker
 * single-use per process while leaving the guard's rejection intact.
 */
export function emitBetterAuthConnectionTargetMarkerOnce(target) {
  if (!isValidBetterAuthTargetBoundarySummary(target)) {
    throw new TypeError("Better Auth connection target marker is invalid.");
  }

  if (Object.prototype.hasOwnProperty.call(globalThis, EMITTED_MARKER)) return false;
  Object.defineProperty(globalThis, EMITTED_MARKER, { value: true });
  console.log(`BREAKDISH_BETTER_AUTH_TARGET ${JSON.stringify(target)}`);
  return true;
}
