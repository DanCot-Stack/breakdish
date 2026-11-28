/**
 * TLS policy for the backup helper's read-only verifier only.
 * Normal operation uses certificate and hostname verification. The emergency
 * mode is accepted only when the caller passes both explicit opt-in markers.
 */
export function resolveBackupReadonlyTlsPolicy({ mode, acknowledged } = {}) {
  const selectedMode = typeof mode === "string" ? mode : "";
  const acknowledgement = typeof acknowledged === "string" ? acknowledged : "";

  if (selectedMode === "" && acknowledgement === "") {
    return Object.freeze({
      mode: "verify-full",
      ssl: Object.freeze({ rejectUnauthorized: true }),
      serverIdentityAuthenticated: true,
      tlsRequired: true
    });
  }

  if (selectedMode === "emergency-require" && acknowledgement === "true") {
    return Object.freeze({
      mode: "require",
      ssl: Object.freeze({ rejectUnauthorized: false }),
      serverIdentityAuthenticated: false,
      tlsRequired: true
    });
  }

  return null;
}
