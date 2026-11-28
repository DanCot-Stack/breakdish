import test from "node:test";
import assert from "node:assert/strict";
import {
  eventMatchAttestationText,
  eventMatchConfirmationMode,
  normalizeEventMatchSides
} from "./event-match-identity-policy.mjs";

const registered = (entryId, userId, side) => ({ entryId, userId, identityKind: "registered", side });
const guest = (entryId, displayName, side) => ({ entryId, displayName, identityKind: "guest", side });

test("event identity policy keeps registered sides account-linked and uses ordinary two-sided confirmation", () => {
  const sides = normalizeEventMatchSides([
    registered("entry-1", "user-1", 1), registered("entry-2", "user-2", 2)
  ]);
  assert.equal(eventMatchConfirmationMode(sides), "both_sides");
  assert.equal(eventMatchAttestationText("both_sides"), null);
});

test("guest versus registered and guest versus guest use a truthful organiser attestation", () => {
  for (const sides of [
    [guest("entry-g", "Guest One", 1), registered("entry-r", "user-r", 2)],
    [guest("entry-a", "Guest One", 1), guest("entry-b", "Guest Two", 2)]
  ]) {
    const normalized = normalizeEventMatchSides(sides);
    assert.equal(eventMatchConfirmationMode(normalized), "event_organizer_attestation");
    assert.match(eventMatchAttestationText("event_organizer_attestation"), /guest entrants are not independently confirmed/);
    assert.equal(normalized.some((side) => Object.hasOwn(side, "userId") && side.identityKind === "guest"), false);
  }
});

test("event identity policy rejects identity linking, duplicate entrants, duplicate accounts and side reorder", () => {
  assert.throws(() => normalizeEventMatchSides([guest("entry-g", "Guest", 1), { ...registered("entry-r", "user-r", 2), userId: null }]), /registered account/);
  assert.throws(() => normalizeEventMatchSides([guest("same", "Guest One", 1), guest("same", "Guest Two", 2)]), /cannot play against itself/);
  assert.throws(() => normalizeEventMatchSides([registered("entry-a", "same-user", 1), registered("entry-b", "same-user", 2)]), /cannot occupy both/);
  assert.throws(() => normalizeEventMatchSides([guest("entry-a", "Guest One", 2), guest("entry-b", "Guest Two", 1)]), /ordered as side one/);
});
