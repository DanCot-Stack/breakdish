import assert from "node:assert/strict";
import test from "node:test";
import { chooseRotationSafeEventTable, findSharedScheduleConflict } from "./event-table-allocation.js";

test("event allocation selects the first free table that neither player used last", () => {
  const candidates = [{ id: "table-1" }, { id: "table-2" }, { id: "table-3" }];
  assert.deepEqual(chooseRotationSafeEventTable(candidates, new Set(["table-1", "table-2"])), candidates[2]);
});

test("event allocation never relaxes consecutive-table avoidance when every table repeats", () => {
  assert.equal(chooseRotationSafeEventTable([{ id: "table-1" }, { id: "table-2" }], new Set(["table-1", "table-2"])), null);
});

test("event allocation safely handles no inventory and rejects malformed inputs", () => {
  assert.equal(chooseRotationSafeEventTable([], new Set()), null);
  assert.throws(() => chooseRotationSafeEventTable(null, new Set()), /required/);
  assert.throws(() => chooseRotationSafeEventTable([], []), /required/);
});

test("shared schedule detects overlapping physical table and player reservations across event types", () => {
  const proposed = { physicalTableId: "venue-table-1", startsAt: "2026-12-15T12:00:00Z", endsAt: "2026-12-15T12:45:00Z", playerIds: ["p1", "p2"] };
  assert.deepEqual(findSharedScheduleConflict(proposed, [
    { id: "league-match", physicalTableId: "other-table", startsAt: "2026-12-15T12:10:00Z", endsAt: "2026-12-15T13:00:00Z", playerIds: ["p1", "p3"] }
  ]), { kind: "player", reservationId: "league-match", playerId: "p1" });
  assert.deepEqual(findSharedScheduleConflict(proposed, [
    { id: "flyer-match", physicalTableId: "venue-table-1", startsAt: "2026-12-15T12:10:00Z", endsAt: "2026-12-15T13:00:00Z", playerIds: ["p3", "p4"] }
  ]), { kind: "physical_table", reservationId: "flyer-match" });
});

test("shared schedule uses half-open intervals and ignores explicitly released reservations", () => {
  const proposed = { physicalTableId: "table-1", startsAt: "2026-12-15T12:00:00Z", endsAt: "2026-12-15T13:00:00Z", playerIds: ["p1", "p2"] };
  assert.equal(findSharedScheduleConflict(proposed, [
    { id: "adjacent", physicalTableId: "table-1", startsAt: "2026-12-15T13:00:00Z", endsAt: "2026-12-15T14:00:00Z", playerIds: ["p1" ] },
    { id: "released", physicalTableId: "table-1", startsAt: "2026-12-15T12:20:00Z", endsAt: "2026-12-15T12:40:00Z", playerIds: ["p1"], active: false }
  ]), null);
});

test("shared schedule fails closed on invalid intervals and missing canonical identities", () => {
  assert.throws(() => findSharedScheduleConflict({}, []), /valid positive time interval/);
  assert.throws(() => findSharedScheduleConflict({
    physicalTableId: " ", startsAt: "2026-12-15T12:00:00Z", endsAt: "2026-12-15T13:00:00Z", playerIds: []
  }, []), /canonical physical table identity/);
});
