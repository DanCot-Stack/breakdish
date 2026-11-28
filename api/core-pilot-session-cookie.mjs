const SESSION_COOKIE_PATTERN = /^(?:__Secure-)?better-auth\.session_token=/i;

export function findBetterAuthSessionCookie(response) {
  const cookies = response.headers.getSetCookie?.() ?? [response.headers.get("set-cookie") ?? ""];
  return cookies.find((value) => SESSION_COOKIE_PATTERN.test(value)) ?? null;
}
