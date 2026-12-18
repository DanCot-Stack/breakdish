const EXPECTED_LOOPBACK_INET_TEXT = new Set(["127.0.0.1", "127.0.0.1/32"]);

// PostgreSQL may return inet_server_addr() as text with its explicit /32 mask.
// Accept only the exact configured IPv4 endpoint in either textual form.
export function isExpectedLoopbackServerAddress(value) {
  return typeof value === "string" && EXPECTED_LOOPBACK_INET_TEXT.has(value);
}
