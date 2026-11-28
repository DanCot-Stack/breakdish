import test from "node:test";
import assert from "node:assert/strict";
import {
  GUEST_DISPLAY_NAME_MAX_CODE_POINTS,
  isGuestMatchCategory,
  isOwnerAttestationMode,
  validateGuestDisplayName
} from "./guest-opponent-policy.js";

test("guest display names trim and accept 1–80 visible Unicode code points", () => {
  assert.equal(validateGuestDisplayName("  Pool Guest  "), "Pool Guest");
  assert.equal(validateGuestDisplayName("🎱"), "🎱");
  assert.equal(validateGuestDisplayName("x".repeat(GUEST_DISPLAY_NAME_MAX_CODE_POINTS)), "x".repeat(80));
});

test("guest display names reject empty, overlong, non-string and control-character values", () => {
  for (const value of ["", " \t ", "x".repeat(81), "\nGuest", "Guest\r", "Guest\u0085", null, 7]) {
    assert.throws(() => validateGuestDisplayName(value), TypeError);
  }
});

test("guest match categories and owner attestation mode are explicit", () => {
  assert.equal(isGuestMatchCategory("casual_singles"), true);
  assert.equal(isGuestMatchCategory("practice"), true);
  assert.equal(isGuestMatchCategory("singles_league"), false);
  assert.equal(isOwnerAttestationMode("owner_attestation"), true);
  assert.equal(isOwnerAttestationMode("both_sides"), false);
});
