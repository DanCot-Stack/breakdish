import test from "node:test";
import assert from "node:assert/strict";
import {
  createLocalVenueReportPreview,
  createLocalVenueSuggestionPreview,
  filterSyntheticVenues,
  findPossibleVenueDuplicates,
  reviewLocalVenueQueueItem,
  SYNTHETIC_VENUES,
  validateVenueSuggestion
} from "./venue-directory.mjs";

const validSuggestion = {
  name: "Example Cue Club", town: "Exampleton", address: "1 Example Road", postcode: "ZZ1 1ZZ",
  phone: "", website: "", tableType: "english", tableCount: "3", notes: "", confirmed: true
};

test("venue filters search name, town and postcode and compose table/facility filters", () => {
  assert.deepEqual(filterSyntheticVenues(SYNTHETIC_VENUES, { query: "EXAMPLETon" }).map((item) => item.id), ["demo-01"]);
  assert.deepEqual(filterSyntheticVenues(SYNTHETIC_VENUES, { query: "zz2", type: "Sports bar" }).map((item) => item.id), ["demo-02"]);
  assert.deepEqual(filterSyntheticVenues(SYNTHETIC_VENUES, { tableType: "English pool", facility: "Food" }).map((item) => item.id), ["demo-02"]);
  assert.throws(() => filterSyntheticVenues(null), /must be a list/);
});

test("suggestion validation returns only safe reason codes and accepts optional contact fields", () => {
  assert.deepEqual(validateVenueSuggestion(validSuggestion), { valid: true, reason: null });
  const invalid = validateVenueSuggestion({ ...validSuggestion, name: "Private name must not be echoed", tableCount: "2.5" });
  assert.equal(invalid.valid, false);
  assert.equal(invalid.reason, "table-count");
  assert.equal(JSON.stringify(invalid).includes("Private name"), false);
  assert.equal(validateVenueSuggestion({ ...validSuggestion, website: "javascript:alert(1)" }).reason, "website-scheme");
  assert.equal(validateVenueSuggestion({ ...validSuggestion, website: "https://user:secret@example.invalid" }).reason, "website-scheme");
  assert.equal(validateVenueSuggestion({ ...validSuggestion, confirmed: false }).reason, "preview-confirmation");
});

test("duplicate candidates use normalized venue name or postcode and return only record IDs", () => {
  const ids = findPossibleVenueDuplicates({ name: " the example cue club ", postcode: "zz1 1zz" }, SYNTHETIC_VENUES);
  assert.deepEqual(ids, ["demo-01"]);
  assert.deepEqual(findPossibleVenueDuplicates({ name: "New Venue", postcode: "AA1 1AA" }, SYNTHETIC_VENUES), []);
});

test("suggestion preview starts pending or duplicate-flagged and never publishes automatically", () => {
  const pending = createLocalVenueSuggestionPreview(validSuggestion, { id: "preview-suggestion-1", createdAt: "2026-10-23T12:00:00.000Z" });
  assert.equal(pending.valid, true);
  assert.equal(pending.item.status, "pending");
  const duplicate = createLocalVenueSuggestionPreview(validSuggestion, {
    id: "preview-suggestion-2", duplicateMatchIds: ["demo-01"], createdAt: "2026-10-23T12:00:00.000Z"
  });
  assert.equal(duplicate.item.status, "possible_duplicate");
  assert.equal(duplicate.item.audit.length, 1);
  assert.throws(() => createLocalVenueSuggestionPreview(validSuggestion, { id: "unsafe-id" }), /local preview ID/);
});

test("demo administrator review requires checks, reasons, preserves audit and cannot publish the directory", () => {
  const { item } = createLocalVenueSuggestionPreview(validSuggestion, { id: "preview-suggestion-3", createdAt: "2026-10-23T12:00:00.000Z" });
  assert.throws(() => reviewLocalVenueQueueItem(item, "verify_details"), /address and playable-table checks/i);
  assert.throws(() => reviewLocalVenueQueueItem(item, "request_information", { reason: "short" }), /10 to 500/);
  const verified = reviewLocalVenueQueueItem(item, "verify_details", {
    addressChecked: true, tableAvailabilityChecked: true, reviewedAt: "2026-10-23T12:01:00.000Z"
  });
  const approved = reviewLocalVenueQueueItem(verified, "approve_preview", { reviewedAt: "2026-10-23T12:02:00.000Z" });
  assert.equal(approved.status, "approved_in_preview");
  assert.equal(approved.audit.length, 3);
  assert.equal(item.status, "pending", "transitions do not mutate the submitted item");
  assert.throws(() => reviewLocalVenueQueueItem(approved, "approve_preview"), /not valid/);
});

test("venue issue reports support controlled categories and reasoned local closure", () => {
  const report = createLocalVenueReportPreview({
    id: "preview-report-1", venueId: "demo-01", category: "missing_tables", details: "Preview note",
    createdAt: "2026-10-23T12:00:00.000Z"
  });
  assert.throws(() => createLocalVenueReportPreview({ id: "preview-report-2", venueId: "real-venue", category: "closed" }), /valid synthetic venue report/);
  assert.throws(() => reviewLocalVenueQueueItem(report, "close_report", { reason: "short" }), /10 to 500/);
  const closed = reviewLocalVenueQueueItem(report, "close_report", { reason: "Checked this synthetic example" });
  assert.equal(closed.status, "closed_in_preview");
  assert.equal(closed.audit.at(-1).action, "close_report");
});
