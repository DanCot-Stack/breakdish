import { isSyntheticProfileBrowserEmail } from "./super-admin-profile-browser-safety.mjs";

/** Prevent non-synthetic signup attempts before Better Auth can create a test account. */
export function createSuperAdminProfileBrowserSignupGuard() {
  return (request, response, next) => {
    let payload;
    try {
      const body = Buffer.isBuffer(request.body) ? request.body.toString("utf8") : request.body;
      payload = typeof body === "string" ? JSON.parse(body) : body;
    } catch {
      return response.status(400).json({ error: "Use a synthetic test account address for this isolated browser test." });
    }

    if (!isSyntheticProfileBrowserEmail(payload?.email)) {
      return response.status(400).json({ error: "Use a synthetic test account address for this isolated browser test." });
    }
    return next();
  };
}

/** Map driver details to a small diagnostic allowlist for the guarded console. */
export function getGuardedSuperAdminSignupFailureCategory(req, error, { enabled = false } = {}) {
  if (enabled !== true || req?.method !== "POST" || req?.path !== "/api/auth/sign-up/email") return null;
  // Database adapters may preserve a driver SQLSTATE on the error itself or
  // one wrapper level below it. Read only that fixed code field; never surface
  // the wrapped message, query, connection details, or arbitrary properties.
  const code = error?.code ?? error?.cause?.code ?? error?.original?.code;
  if (code === "42501") return "guarded-registration-database-permission-denied";
  if (typeof code === "string" && /^08[A-Z0-9]{3}$/u.test(code)) return "guarded-registration-database-connection-failed";
  if (typeof code === "string" && /^28[A-Z0-9]{3}$/u.test(code)) return "guarded-registration-database-authentication-failed";
  if (typeof code === "string" && /^[0-9A-Z]{5}$/u.test(code)) return "guarded-registration-database-query-failed";
  return "guarded-registration-api-error";
}

/** Record only that the guarded synthetic signup ended in a server error. */
export function observeGuardedSuperAdminSignupResponse(req, res, {
  enabled = false,
  report = () => {}
} = {}) {
  if (enabled !== true || req?.method !== "POST" || req?.path !== "/api/auth/sign-up/email") return;
  if (typeof res?.once !== "function") return;

  res.once("finish", () => {
    if (!Number.isInteger(res.statusCode) || res.statusCode < 500) return;
    try { report("guarded-registration-api-5xx"); } catch { /* Diagnostics must not affect responses. */ }
  });
}
