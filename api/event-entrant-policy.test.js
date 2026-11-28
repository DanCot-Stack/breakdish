import assert from "node:assert/strict";
import test from "node:test";
import {
  assertGuestEntrantEditable,
  normalizeFlyerGuestName,
  normalizePhysicalTableLabel,
  normalizeVenueTableMode
} from "./event-entrant-policy.js";

test("guest entrant names are trimmed, bounded and never imply a registered identity", () => {
  assert.equal(normalizeFlyerGuestName("  Alex Guest  "), "Alex Guest");
  assert.equal(Array.from(normalizeFlyerGuestName("x".repeat(80))).length, 80);
  assert.throws(() => normalizeFlyerGuestName(""), /1 to 80/);
  assert.throws(() => normalizeFlyerGuestName("x".repeat(81)), /1 to 80/);
  assert.throws(() => normalizeFlyerGuestName("A\nB"), /control characters/);
  assert.throws(() => normalizeFlyerGuestName("A\u200bB"), /control characters/);
});

test("physical table labels preserve display text and normalize comparison identity", () => {
  assert.deepEqual(normalizePhysicalTableLabel("  Table   Ａ  "), {
    label: "Table A",
    comparisonKey: "table a"
  });
  assert.equal(normalizePhysicalTableLabel("  2  ").comparisonKey, "2");
  assert.throws(() => normalizePhysicalTableLabel(" \t "), /control characters|1 to 80/);
  assert.throws(() => normalizePhysicalTableLabel("A\rB"), /control characters/);
  assert.throws(() => normalizePhysicalTableLabel("x".repeat(81)), /1 to 80/);
});

test("single-table and multi-table venue modes are explicit", () => {
  assert.equal(normalizeVenueTableMode("single_table"), "single_table");
  assert.equal(normalizeVenueTableMode("multi_table"), "multi_table");
  assert.throws(() => normalizeVenueTableMode("guess"), /Choose a single-table/);
});

test("guest entrant identity is frozen when a draw or fixture has captured it", () => {
  assert.doesNotThrow(() => assertGuestEntrantEditable({
    eventStatus: "draft", entryStatus: "approved", hasDraw: false, hasLinkedMatch: false
  }));
  for (const state of [
    { eventStatus: "in_progress", entryStatus: "approved", hasDraw: false, hasLinkedMatch: false },
    { eventStatus: "registration_open", entryStatus: "approved", hasDraw: true, hasLinkedMatch: false },
    { eventStatus: "draft", entryStatus: "approved", hasDraw: false, hasLinkedMatch: true },
    { eventStatus: "draft", entryStatus: "withdrawn", hasDraw: false, hasLinkedMatch: false }
  ]) assert.throws(() => assertGuestEntrantEditable(state), /audited event correction/);
});
