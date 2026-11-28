import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const [signup, account, privacy] = await Promise.all([
  readFile(resolve(root, "signup.html"), "utf8"),
  readFile(resolve(root, "account.html"), "utf8"),
  readFile(resolve(root, "privacy.html"), "utf8")
]);

test("registration disclosure identifies planned visibility and states public profiles are not active", () => {
  assert.match(signup, /display name, supplied photo, competitive statistics, achievements, head-to-head and published competitive results will be public/);
  assert.match(signup, /Biography and town will be public by default with privacy controls/);
  assert.match(signup, /home venue and Practice records stay private unless you choose to publish them/);
  assert.match(signup, /Public profiles are not enabled yet/);
});

test("profile editor warns against residential address and distinguishes current private behavior from future policy", () => {
  assert.match(account, /Your profile is private in the current release/);
  assert.match(account, /Do not enter a residential address in the Location field/);
  assert.match(account, /competitive statistics, achievements, head-to-head and published competitive results public/);
  assert.match(account, /Practice remains separate from competitive statistics/);
});

test("privacy notice records the approved profile rules as future-only until review and enforcement are live", () => {
  assert.match(privacy, /Approved profile policy for a future public profile feature \(not active yet\)/);
  assert.match(privacy, /Existing profile information will not be exposed under these defaults until it has been reviewed/);
});
