import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { isExpectedLoopbackServerAddress } from "./postgres-loopback-address.js";

test("accepts only the configured IPv4 loopback host with or without its exact /32 mask", () => {
  assert.equal(isExpectedLoopbackServerAddress("127.0.0.1"), true);
  assert.equal(isExpectedLoopbackServerAddress("127.0.0.1/32"), true);
});

test("rejects wider loopback ranges, other addresses and malformed inet text", () => {
  for (const value of [
    "127.0.0.0/8",
    "127.0.0.1/8",
    "127.0.0.1/31",
    "127.0.0.2",
    "127.0.0.2/32",
    "0.0.0.0",
    "::1",
    "::ffff:127.0.0.1",
    "localhost",
    "127.0.0.1/32 ",
    " 127.0.0.1",
    "",
    null,
    undefined
  ]) {
    assert.equal(isExpectedLoopbackServerAddress(value), false, `must reject ${String(value)}`);
  }
});

test("the profile-audit target assertion uses the strict loopback representation check", async () => {
  const source = await readFile(new URL("./super-admin-profile-audit.integration.test.js", import.meta.url), "utf8");
  assert.match(source, /inet_server_addr\(\)::text AS server_address/u);
  assert.match(source, /isExpectedLoopbackServerAddress\(target\.server_address\)/u);
});
