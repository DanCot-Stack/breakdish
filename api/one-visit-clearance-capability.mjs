/**
 * One-Visit Clearance is an explicit per-environment feature flag. It is
 * disabled unless the operator sets the exact value `true`; application code
 * never infers activation from NODE_ENV or from a client request.
 */
export function oneVisitClearanceCapabilityEnabled(environment = process.env) {
  return environment?.BREAKDISH_ONE_VISIT_CLEARANCE_ENABLED === "true";
}
